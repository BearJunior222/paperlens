import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  Crop,
  Link2,
  Loader2,
  MousePointerClick,
  MoveHorizontal,
  PictureInPicture2,
  Search,
  Sigma,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import type {
  BreakdownDepth,
  BreakdownThread,
  ContentKind,
  PaperPageIndex,
  PaperRecord
} from '@shared/types'
import {
  extractEmbeddedOutline,
  extractPdfIndex,
  guessContentKind,
  pdfjsLib
} from '../../services/pdf-utils'
import { countNormalizedMatches, hasFragmentedCharSpacing } from '@shared/search-utils'
import { hasSignificantRectOverlap, mergeLineRects } from '@shared/pdf-layout'
import {
  formatShortcutDisplay,
  hasOpenModalDialog,
  isEditableEventTarget,
  isImeComposing,
  matchesShortcut
} from '@shared/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { PdfPageView, type PendingSelection } from './PdfPageView'
import { FloatingSnipLayer } from './FloatingSnipLayer'

interface PdfWorkbenchProps {
  paper: PaperRecord
  threads: BreakdownThread[]
  activeThreadId: string | null
  onSelectThread: (threadId: string) => void
  snipMode: boolean
  setSnipMode: (v: boolean) => void
  currentPage: number
  setCurrentPage: (page: number) => void
  totalPages: number
  setTotalPages: (total: number) => void
  scale: number
  setScale: React.Dispatch<React.SetStateAction<number>>
}

export const PdfWorkbench: React.FC<PdfWorkbenchProps> = ({
  paper,
  threads,
  activeThreadId,
  onSelectThread,
  snipMode,
  setSnipMode,
  currentPage,
  setCurrentPage,
  totalPages,
  setTotalPages,
  scale,
  setScale
}) => {
  const {
    appSettings,
    modelProfiles,
    settingsOpen,
    createThreadAndBreakdown,
    addAttachmentToThread,
    jumpTarget,
    requestJumpToPage,
    floatingSnips,
    addFloatingSnip,
    removeFloatingSnip,
    refreshPapers,
    showToast
  } = useAppStore()
  const shortcuts = appSettings.shortcuts

  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const snipToggleRef = useRef<HTMLButtonElement | null>(null)
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map())
  const pageRatios = useRef<Map<number, number>>(new Map())
  const firstPageWidthRef = useRef<number>(612)
  const restoredLastPageRef = useRef<string | null>(null)

  // Jump navigation history (Alt+Left / Alt+Right / mouse side buttons)
  const navHistoryRef = useRef<{ back: number[]; forward: number[] }>({ back: [], forward: [] })
  const [navState, setNavState] = useState<{ canBack: boolean; canForward: boolean }>({
    canBack: false,
    canForward: false
  })

  // Ctrl+F in-PDF search (with 150ms debounce & exact-match scroll nonce)
  const [indexedPages, setIndexedPages] = useState<PaperPageIndex[]>([])
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [searchJumpNonce, setSearchJumpNonce] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const healedIndexPaperRef = useRef<string | null>(null)

  useEffect(() => {
    if (!searchOpen || !searchInput.trim()) {
      setDebouncedSearch('')
      return
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim())
    }, 150)
    return () => clearTimeout(timer)
  }, [searchInput, searchOpen])

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [indexing, setIndexing] = useState(false)
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null)
  const [pendingProfileId, setPendingProfileId] = useState<string | null>(null)
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [focusedHighlightId, setFocusedHighlightId] = useState<string | null>(activeThreadId)
  const [flashingThreadId, setFlashingThreadId] = useState<string | null>(null)
  const [editingZoom, setEditingZoom] = useState(false)
  const [zoomDraft, setZoomDraft] = useState('')
  const [renderScale, setRenderScale] = useState(scale)
  const zoomInputRef = useRef<HTMLInputElement | null>(null)
  const scaleRef = useRef(scale)
  scaleRef.current = scale

  const zoomAnchorRef = useRef<{
    pageNum: number
    u: number
    v: number
    clientX: number
    clientY: number
    centerHorizontal?: boolean
  } | null>(null)

  const centerPageHorizontally = useCallback((preferredPageNum?: number) => {
    const container = scrollContainerRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect()
    const viewportCenterY = containerRect.top + containerRect.height / 2

    let targetEl =
      preferredPageNum !== undefined ? (pageRefs.current.get(preferredPageNum) ?? null) : null
    if (!targetEl) {
      let bestDist = Infinity
      for (const el of pageRefs.current.values()) {
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        const dist =
          viewportCenterY < r.top
            ? r.top - viewportCenterY
            : viewportCenterY > r.bottom
              ? viewportCenterY - r.bottom
              : 0
        if (dist < bestDist) {
          bestDist = dist
          targetEl = el
          if (dist === 0) break
        }
      }
    }

    if (targetEl) {
      const pageRect = targetEl.getBoundingClientRect()
      if (pageRect.width > 0) {
        const pageCenterX = pageRect.left + pageRect.width / 2
        const viewportCenterX = containerRect.left + containerRect.width / 2
        container.scrollLeft += pageCenterX - viewportCenterX
        return
      }
    }
    container.scrollLeft = Math.max(0, (container.scrollWidth - container.clientWidth) / 2)
  }, [])

  const applyAnchoredScale = useCallback(
    (
      nextScaleRaw: number,
      clientX?: number,
      clientY?: number,
      options?: { centerHorizontal?: boolean }
    ) => {
      const clamped = Math.max(0.5, Math.min(3.0, Number(nextScaleRaw.toFixed(4))))
      const oldScale = scaleRef.current
      if (Math.abs(clamped - oldScale) < 0.0005) {
        if (options?.centerHorizontal) {
          centerPageHorizontally()
        }
        return
      }

      const container = scrollContainerRef.current
      if (container) {
        const containerRect = container.getBoundingClientRect()
        const anchorX =
          clientX !== undefined ? clientX : containerRect.left + container.clientWidth / 2
        const anchorY =
          clientY !== undefined ? clientY : containerRect.top + container.clientHeight / 2

        // Locate the specific PDF page under (or closest vertically to) the anchor cursor
        let bestPageNum: number | null = null
        let bestRect: DOMRect | null = null
        let bestDist = Infinity

        for (const [pNum, el] of pageRefs.current.entries()) {
          const r = el.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          const dist =
            anchorY < r.top ? r.top - anchorY : anchorY > r.bottom ? anchorY - r.bottom : 0
          if (dist < bestDist) {
            bestDist = dist
            bestPageNum = pNum
            bestRect = r
            if (dist === 0) break
          }
        }

        if (bestPageNum !== null && bestRect) {
          const u = Math.max(0, Math.min(1, (anchorX - bestRect.left) / bestRect.width))
          const v = Math.max(0, Math.min(1, (anchorY - bestRect.top) / bestRect.height))
          zoomAnchorRef.current = {
            pageNum: bestPageNum,
            u,
            v,
            clientX: anchorX,
            clientY: anchorY,
            centerHorizontal: options?.centerHorizontal
          }
        }
      }
      scaleRef.current = clamped
      setScale(clamped)
    },
    [setScale, centerPageHorizontally]
  )

  // Pixel-exact focal point compensation before paint using the anchored page's real post-layout rect
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    const container = scrollContainerRef.current
    if (!anchor || !container) return
    zoomAnchorRef.current = null

    const pageEl = pageRefs.current.get(anchor.pageNum)
    if (!pageEl) return
    const newRect = pageEl.getBoundingClientRect()
    if (newRect.width <= 0 || newRect.height <= 0) return

    const newPointY = newRect.top + anchor.v * newRect.height
    container.scrollTop += newPointY - anchor.clientY

    if (anchor.centerHorizontal) {
      const containerRect = container.getBoundingClientRect()
      const pageCenterX = newRect.left + newRect.width / 2
      const viewportCenterX = containerRect.left + containerRect.width / 2
      container.scrollLeft += pageCenterX - viewportCenterX
    } else {
      const newPointX = newRect.left + anchor.u * newRect.width
      container.scrollLeft += newPointX - anchor.clientX
    }
  }, [scale])

  // Debounce crisp PDF.js re-rasterization so active zooming runs at smooth 60fps
  useEffect(() => {
    const timer = setTimeout(() => {
      setRenderScale(scale)
    }, 100)
    return () => clearTimeout(timer)
  }, [scale])

  const syncNavState = useCallback(() => {
    setNavState({
      canBack: navHistoryRef.current.back.length > 0,
      canForward: navHistoryRef.current.forward.length > 0
    })
  }, [])

  const pushScrollHistory = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container) return
    const curTop = container.scrollTop
    const back = navHistoryRef.current.back
    if (back.length === 0 || Math.abs(back[back.length - 1] - curTop) > 40) {
      back.push(curTop)
      if (back.length > 30) back.shift()
    }
    navHistoryRef.current.forward = []
    syncNavState()
  }, [syncNavState])

  const navigateBack = useCallback(() => {
    const container = scrollContainerRef.current
    const back = navHistoryRef.current.back
    if (!container || back.length === 0) return
    const prevTop = back.pop()!
    navHistoryRef.current.forward.push(container.scrollTop)
    container.scrollTo({ top: prevTop, behavior: 'smooth' })
    syncNavState()
  }, [syncNavState])

  const navigateForward = useCallback(() => {
    const container = scrollContainerRef.current
    const forward = navHistoryRef.current.forward
    if (!container || forward.length === 0) return
    const nextTop = forward.pop()!
    navHistoryRef.current.back.push(container.scrollTop)
    container.scrollTo({ top: nextTop, behavior: 'smooth' })
    syncNavState()
  }, [syncNavState])

  const handleFitWidth = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container || firstPageWidthRef.current <= 0) return
    const activePageEl = pageRefs.current.get(currentPage)
    const activePageWidth = activePageEl?.getBoundingClientRect().width ?? 0
    const basePageWidth =
      activePageWidth > 0 && scaleRef.current > 0
        ? activePageWidth / scaleRef.current
        : firstPageWidthRef.current
    const available = Math.max(240, container.clientWidth - 48)
    applyAnchoredScale(available / basePageWidth, undefined, undefined, {
      centerHorizontal: true
    })
    requestAnimationFrame(() => {
      centerPageHorizontally(currentPage)
    })
  }, [applyAnchoredScale, centerPageHorizontally, currentPage])

  // Compute all matches across indexed pages using unified whitespace/hyphen normalization
  const normalizedSearch = searchOpen ? debouncedSearch : ''
  const searchMatches = useMemo(() => {
    if (!normalizedSearch) return [] as Array<{ pageNumber: number; matchIndexOnPage: number }>
    const hits: Array<{ pageNumber: number; matchIndexOnPage: number }> = []
    for (const p of indexedPages) {
      const countOnPage = countNormalizedMatches(p.rawText, normalizedSearch)
      for (let i = 0; i < countOnPage; i++) {
        hits.push({ pageNumber: p.pageNumber, matchIndexOnPage: i })
        if (hits.length >= 500) return hits
      }
    }
    return hits
  }, [normalizedSearch, indexedPages])

  const activeSearchMatch =
    searchMatches.length > 0 ? searchMatches[activeMatchIdx % searchMatches.length] : null

  const jumpToSearchMatch = useCallback(
    (nextIndex: number, recordHistory = true) => {
      if (searchMatches.length === 0) return
      const wrapped = ((nextIndex % searchMatches.length) + searchMatches.length) % searchMatches.length
      setActiveMatchIdx(wrapped)
      setSearchJumpNonce((n) => n + 1)
      const hit = searchMatches[wrapped]
      const targetEl = pageRefs.current.get(hit.pageNumber)
      if (targetEl) {
        if (recordHistory) pushScrollHistory()
        // If match is on a different page, bring that page near viewport so TextLayer renders and snaps to exact match
        if (hit.pageNumber !== currentPage) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
          setCurrentPage(hit.pageNumber)
        }
      }
    },
    [searchMatches, pushScrollHistory, setCurrentPage, currentPage]
  )

  useEffect(() => {
    if (!normalizedSearch || searchMatches.length === 0) {
      setActiveMatchIdx(0)
      return
    }
    const firstNear = searchMatches.findIndex((m) => m.pageNumber >= currentPage)
    const idx = firstNear >= 0 ? firstNear : 0
    setActiveMatchIdx(idx)
    setSearchJumpNonce((n) => n + 1)
    const hit = searchMatches[idx]
    const targetEl = pageRefs.current.get(hit.pageNumber)
    if (targetEl && hit.pageNumber !== currentPage) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [normalizedSearch, searchMatches.length])

  // Ensure searchable page text is ready & unfragmented when search opens (also heals preserved HMR state)
  useEffect(() => {
    if (!searchOpen || !pdfDoc) return
    if (healedIndexPaperRef.current === paper.id) return
    if (indexedPages.length > 0 && !hasFragmentedCharSpacing(indexedPages)) return
    healedIndexPaperRef.current = paper.id
    let cancelled = false
    void extractPdfIndex(pdfDoc).then((rebuilt) => {
      if (!cancelled) {
        setIndexedPages(
          rebuilt.pages.map((p) => ({
            paperId: paper.id,
            pageNumber: p.pageNumber,
            rawText: p.rawText,
            blocks: p.blocks
          }))
        )
        void window.api.papers
          .saveIndex({
            paperId: paper.id,
            pageCount: rebuilt.pageCount,
            outline: rebuilt.outline,
            pages: rebuilt.pages
          })
          .catch(() => {})
      }
    })
    return () => {
      cancelled = true
    }
  }, [searchOpen, pdfDoc, indexedPages, paper.id])

  // Group threads by page for O(1) lookup per PdfPageView
  const threadsByPage = useMemo(() => {
    const map = new Map<number, BreakdownThread[]>()
    for (const t of threads) {
      const list = map.get(t.pageNumber) ?? []
      list.push(t)
      map.set(t.pageNumber, list)
    }
    return map
  }, [threads])

  // Reset per-selection model override whenever a new text/region selection is created or cleared
  useEffect(() => {
    setPendingProfileId(null)
    setModelPickerOpen(false)
  }, [pendingSelection])

  const eligiblePendingModels = useMemo(() => {
    if (!pendingSelection) return []
    if (pendingSelection.selectionType === 'region') {
      return modelProfiles.filter((p) => p.supportsVision)
    }
    return modelProfiles
  }, [pendingSelection, modelProfiles])

  const defaultPendingModel = useMemo(() => {
    if (!pendingSelection || eligiblePendingModels.length === 0) return null
    if (pendingSelection.selectionType === 'region') {
      return eligiblePendingModels.find((p) => p.isDefaultVision) ?? eligiblePendingModels[0]
    }
    return eligiblePendingModels.find((p) => p.isDefaultText) ?? eligiblePendingModels[0]
  }, [pendingSelection, eligiblePendingModels])

  const selectedPendingModel = useMemo(() => {
    if (pendingProfileId) {
      const matched = eligiblePendingModels.find((p) => p.id === pendingProfileId)
      if (matched) return matched
    }
    return defaultPendingModel
  }, [pendingProfileId, eligiblePendingModels, defaultPendingModel])

  const isPendingModelOverridden = Boolean(
    selectedPendingModel &&
      defaultPendingModel &&
      selectedPendingModel.id !== defaultPendingModel.id
  )

  // Detect whether the current selection overlaps any already-highlighted text or region box on the page
  const overlapsExistingAnchor = useMemo(() => {
    if (!pendingSelection || pendingSelection.rects.length === 0) return false
    const pageThreads = threadsByPage.get(pendingSelection.pageNumber) ?? []
    if (pageThreads.length === 0) return false
    return pageThreads.some((t) => {
      const tRects = t.selectionType === 'text' ? mergeLineRects(t.rects) : t.rects
      return hasSignificantRectOverlap(pendingSelection.rects, tRects)
    })
  }, [pendingSelection, threadsByPage])

  const handleCopySelection = async () => {
    const text = pendingSelection?.selectedText.trim()
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      showToast('已复制选中文本', 'success')
    } catch {
      showToast('复制失败，请按 Ctrl+C 手动复制', 'error')
    }
    setPendingSelection(null)
    window.getSelection()?.removeAllRanges()
  }

  // Load PDF document & run one-time background text index
  useEffect(() => {
    let cancelled = false
    let loadedDoc: PDFDocumentProxy | null = null

    const load = async () => {
      setLoading(true)
      setLoadError(null)
      setPendingSelection(null)
      navHistoryRef.current = { back: [], forward: [] }
      syncNavState()
      restoredLastPageRef.current = null
      try {
        const bytes = await window.api.papers.readPdf(paper.id)
        if (cancelled) return

        const loadingTask = pdfjsLib.getDocument({ data: bytes })
        loadedDoc = await loadingTask.promise
        if (cancelled) {
          void loadedDoc.destroy()
          return
        }

        try {
          const p1 = await loadedDoc.getPage(1)
          firstPageWidthRef.current = p1.getViewport({ scale: 1 }).width || 612
        } catch {
          firstPageWidthRef.current = 612
        }

        setPdfDoc(loadedDoc)
        setTotalPages(loadedDoc.numPages)
        setLoading(false)

        // Always sync authentic built-in PDF bookmarks as outline (never heuristic guesses)
        const embeddedOutline = await extractEmbeddedOutline(loadedDoc)
        if (!cancelled && JSON.stringify(embeddedOutline) !== JSON.stringify(paper.outline)) {
          await window.api.papers.updateMeta(paper.id, { outline: embeddedOutline })
          await refreshPapers()
        }

        // Ensure local text index exists for context-aware breakdowns & Ctrl+F search
        const alreadyIndexed = await window.api.papers.hasIndex(paper.id)
        if (!alreadyIndexed && !cancelled) {
          setIndexing(true)
          try {
            const index = await extractPdfIndex(loadedDoc)
            if (!cancelled) {
              await window.api.papers.saveIndex({
                paperId: paper.id,
                pageCount: index.pageCount,
                outline: embeddedOutline,
                pages: index.pages
              })
              setIndexedPages(
                index.pages.map((p) => ({
                  paperId: paper.id,
                  pageNumber: p.pageNumber,
                  rawText: p.rawText,
                  blocks: p.blocks
                }))
              )
              await refreshPapers()
            }
          } finally {
            if (!cancelled) setIndexing(false)
          }
        } else if (!cancelled) {
          const savedPages = window.api.papers.getPages
            ? await window.api.papers.getPages(paper.id).catch(() => [])
            : []
          const needsUpgrade = savedPages.length === 0 || hasFragmentedCharSpacing(savedPages)
          if (!cancelled && !needsUpgrade) {
            setIndexedPages(savedPages)
          } else if (!cancelled) {
            // Re-extract clean geometry-aware text index (fixes legacy per-char spaced indices & HMR fallback)
            const rebuilt = await extractPdfIndex(loadedDoc)
            if (!cancelled) {
              setIndexedPages(
                rebuilt.pages.map((p) => ({
                  paperId: paper.id,
                  pageNumber: p.pageNumber,
                  rawText: p.rawText,
                  blocks: p.blocks
                }))
              )
              if (savedPages.length > 0) {
                void window.api.papers
                  .saveIndex({
                    paperId: paper.id,
                    pageCount: rebuilt.pageCount,
                    outline: embeddedOutline,
                    pages: rebuilt.pages
                  })
                  .catch(() => {})
              }
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'PDF 加载失败')
          setLoading(false)
        }
      }
    }

    void load()

    return () => {
      cancelled = true
      if (loadedDoc) {
        void loadedDoc.destroy()
      }
    }
  }, [paper.id])

  // Sync focused PDF highlight when switching threads from sidebar/creation
  useEffect(() => {
    setFocusedHighlightId(activeThreadId)
  }, [activeThreadId])

  // Dismiss any selection / snip mode / PDF highlight focus when clicking elsewhere (keeps chat panel open!)
  useEffect(() => {
    const onGlobalMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (popoverRef.current?.contains(target)) return

      if (pendingSelection) {
        setPendingSelection(null)
        window.getSelection()?.removeAllRanges()
      }

      // Clicking outside the PDF canvas area cancels snip mode and clears PDF focus highlight
      const inPdfCanvas = scrollContainerRef.current?.contains(target)
      const inSnipBtn = snipToggleRef.current?.contains(target)
      if (!inPdfCanvas && !inSnipBtn && snipMode) {
        setSnipMode(false)
      }
      if (!inPdfCanvas && focusedHighlightId) {
        setFocusedHighlightId(null)
      }
    }
    window.addEventListener('mousedown', onGlobalMouseDown)
    return () => window.removeEventListener('mousedown', onGlobalMouseDown)
  }, [pendingSelection, snipMode, focusedHighlightId, setSnipMode])

  // Smooth rAF-coalesced Ctrl + Mouse Wheel proportional zoom anchored to cursor
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    let pendingDelta = 0
    let lastClientX = 0
    let lastClientY = 0
    let rafId: number | null = null

    const flushZoom = () => {
      rafId = null
      if (pendingDelta === 0) return
      const delta = pendingDelta
      pendingDelta = 0
      const clampedDelta = Math.max(-300, Math.min(300, delta))
      // ~9-11% per standard Windows wheel notch (deltaY ~100-120), silky on trackpad pinch
      const factor = Math.exp(-clampedDelta * 0.0009)
      applyAnchoredScale(scaleRef.current * factor, lastClientX, lastClientY)
    }

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      // Normalize wheel delta across pixel/line/page modes
      const normalizedDelta =
        e.deltaMode === 1 ? e.deltaY * 30 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY
      pendingDelta += normalizedDelta
      lastClientX = e.clientX
      lastClientY = e.clientY
      if (rafId === null) {
        rafId = window.requestAnimationFrame(flushZoom)
      }
    }

    container.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      container.removeEventListener('wheel', onWheel)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [applyAnchoredScale])

  // Auto-restore last read page right after PDF renders
  useEffect(() => {
    if (!pdfDoc || loading || totalPages === 0) return
    if (restoredLastPageRef.current === paper.id) return
    restoredLastPageRef.current = paper.id

    const targetPage = Math.min(Math.max(1, paper.lastReadPage || 1), totalPages)
    if (targetPage <= 1) return

    requestAnimationFrame(() => {
      const el = pageRefs.current.get(targetPage)
      if (el) {
        el.scrollIntoView({ behavior: 'auto', block: 'start' })
        setCurrentPage(targetPage)
      }
    })
  }, [pdfDoc, loading, totalPages, paper.id, paper.lastReadPage, setCurrentPage])

  // Dynamic user-customizable keyboard shortcuts (paused while Settings or any modal dialog is open)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || hasOpenModalDialog()) return

      const inEditable = isEditableEventTarget(e.target)
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey

      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.findInPdf)) {
        e.preventDefault()
        if (e.target !== searchInputRef.current) {
          const domSelection = window.getSelection()?.toString() ?? ''
          const rawSelected = (domSelection || pendingSelection?.selectedText || '')
            .replace(/\s+/g, ' ')
            .trim()
          if (rawSelected && rawSelected.length <= 120) {
            setSearchInput(rawSelected)
            setDebouncedSearch(rawSelected)
          }
        }
        setSearchOpen(true)
        setTimeout(() => {
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }, 0)
        return
      }
      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.navBack)) {
        e.preventDefault()
        navigateBack()
        return
      }
      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.navForward)) {
        e.preventDefault()
        navigateForward()
        return
      }
      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.fitWidth)) {
        e.preventDefault()
        handleFitWidth()
        return
      }
      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.zoomIn)) {
        e.preventDefault()
        applyAnchoredScale(scaleRef.current + 0.3)
        return
      }
      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.zoomOut)) {
        e.preventDefault()
        applyAnchoredScale(scaleRef.current - 0.3)
        return
      }
      if (
        (!inEditable || hasModifier || e.key === 'Escape') &&
        !isImeComposing(e) &&
        matchesShortcut(e, shortcuts.cancelAction)
      ) {
        if (searchOpen) {
          e.preventDefault()
          setSearchOpen(false)
          return
        }
        if (!inEditable) {
          setPendingSelection(null)
          if (snipMode) setSnipMode(false)
        }
        return
      }

      if ((!inEditable || hasModifier) && matchesShortcut(e, shortcuts.toggleSnip)) {
        e.preventDefault()
        setSnipMode(!snipMode)
        setPendingSelection(null)
      }
    }

    // Mouse side buttons (Back = 3, Forward = 4)
    const onMouseUpSide = (e: MouseEvent) => {
      if (settingsOpen) return
      if (e.button === 3) {
        e.preventDefault()
        navigateBack()
      } else if (e.button === 4) {
        e.preventDefault()
        navigateForward()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseUpSide)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mouseup', onMouseUpSide)
    }
  }, [
    settingsOpen,
    shortcuts,
    snipMode,
    setSnipMode,
    searchOpen,
    pendingSelection,
    navigateBack,
    navigateForward,
    handleFitWidth,
    applyAnchoredScale
  ])

  // Persist reading page periodically
  useEffect(() => {
    if (!pdfDoc || currentPage < 1) return
    const timer = setTimeout(() => {
      void window.api.papers.updateMeta(paper.id, { lastReadPage: currentPage })
    }, 900)
    return () => clearTimeout(timer)
  }, [paper.id, currentPage, pdfDoc])

  // Respond to jump-to-page requests from sidebar, thread header, or floating snips (recording history!)
  useEffect(() => {
    if (!jumpTarget || !pdfDoc) return
    const targetEl = pageRefs.current.get(jumpTarget.pageNumber)
    if (targetEl) {
      pushScrollHistory()
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setCurrentPage(jumpTarget.pageNumber)
      if (jumpTarget.threadId) {
        setFocusedHighlightId(jumpTarget.threadId)
        setFlashingThreadId(jumpTarget.threadId)
        setTimeout(() => setFlashingThreadId(null), 1900)
      }
    }
  }, [jumpTarget, pdfDoc, setCurrentPage, pushScrollHistory])

  const registerPageRef = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) {
      pageRefs.current.set(pageNum, el)
    } else {
      pageRefs.current.delete(pageNum)
    }
  }, [])

  const handlePageVisible = useCallback(
    (pageNum: number, ratio: number) => {
      pageRatios.current.set(pageNum, ratio)
      let bestPage = currentPage
      let bestRatio = -1
      for (const [p, r] of pageRatios.current.entries()) {
        if (r > bestRatio) {
          bestRatio = r
          bestPage = p
        }
      }
      if (bestRatio > 0.15 && bestPage !== currentPage) {
        setCurrentPage(bestPage)
      }
    },
    [currentPage, setCurrentPage]
  )

  const handleTriggerAction = async (
    overrideKind?: ContentKind,
    overrideDepth: BreakdownDepth = 'technical',
    runAi = true
  ) => {
    if (!pendingSelection) return
    const sel = pendingSelection
    // Only pin modelProfileId when the user explicitly overrode the model in the popover;
    // otherwise leave null so the thread dynamically follows the latest global default model.
    const chosenProfileId = isPendingModelOverridden ? (selectedPendingModel?.id ?? null) : null
    setPendingSelection(null)
    setPendingProfileId(null)
    setModelPickerOpen(false)
    window.getSelection()?.removeAllRanges()

    const kind =
      overrideKind ?? guessContentKind(sel.selectionType, sel.selectedText, sel.rects[0])

    try {
      await createThreadAndBreakdown(
        {
          paperId: paper.id,
          pageNumber: sel.pageNumber,
          selectionType: sel.selectionType,
          selectedText: sel.selectedText,
          imageDataUrl: sel.imageDataUrl,
          rects: sel.rects,
          contentKind: kind,
          depthMode: overrideDepth,
          modelProfileId: chosenProfileId
        },
        runAi
      )
      if (snipMode) {
        setSnipMode(false)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建拆解失败', 'error')
    }
  }

  const handleAttachToActiveThread = async () => {
    if (!pendingSelection || !activeThreadId) return
    const sel = pendingSelection
    setPendingSelection(null)
    window.getSelection()?.removeAllRanges()

    try {
      await addAttachmentToThread({
        threadId: activeThreadId,
        paperId: paper.id,
        pageNumber: sel.pageNumber,
        selectionType: sel.selectionType,
        selectedText: sel.selectedText,
        imageDataUrl: sel.imageDataUrl,
        rects: sel.rects
      })
      if (snipMode) {
        setSnipMode(false)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '追加引用失败', 'error')
    }
  }

  const startEditingZoom = () => {
    setZoomDraft(String(Math.round(scale * 100)))
    setEditingZoom(true)
    setTimeout(() => {
      zoomInputRef.current?.focus()
      zoomInputRef.current?.select()
    }, 0)
  }

  const commitZoomEdit = () => {
    const raw = zoomDraft.trim()
    setEditingZoom(false)
    if (!raw) return
    const hasPercent = raw.endsWith('%')
    const numeric = Number.parseFloat(hasPercent ? raw.slice(0, -1).trim() : raw)
    if (Number.isNaN(numeric) || numeric <= 0) return
    const ratio = hasPercent || numeric > 4 ? numeric / 100 : numeric
    applyAnchoredScale(ratio)
  }

  return (
    <div className="relative flex h-full flex-col bg-apple-underpage">
      {/* Centered Floating Liquid Glass PDF Capsule (PDF scrolls visibly underneath) */}
      <div
        onMouseDown={(e) => e.stopPropagation()}
        className="apple-glass-pill absolute left-1/2 top-3 z-30 flex -translate-x-1/2 items-center gap-1 rounded-full px-1.5 py-1 text-[12px]"
      >
        <div className="apple-segmented flex items-center">
          <button
            type="button"
            onClick={() => {
              setSnipMode(false)
              setPendingSelection(null)
            }}
            className={`flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium transition ${
              !snipMode
                ? 'apple-segmented-active'
                : 'text-apple-label-secondary hover:text-apple-primary'
            }`}
          >
            <MousePointerClick className="h-3.5 w-3.5" />
            划词
          </button>
          <button
            type="button"
            ref={snipToggleRef}
            onClick={() => {
              setSnipMode(true)
              setPendingSelection(null)
            }}
            className={`flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2.5 text-[12px] font-medium transition ${
              snipMode
                ? 'apple-btn-primary'
                : 'text-apple-label-secondary hover:text-apple-primary'
            }`}
            title={`按 ${formatShortcutDisplay(shortcuts.toggleSnip)} 快速切换框选公式或架构图`}
          >
            <Crop className="h-3.5 w-3.5" />
            框选 ({formatShortcutDisplay(shortcuts.toggleSnip)})
          </button>
        </div>

        {(navState.canBack || navState.canForward) && (
          <>
            <div className="mx-0.5 h-4 w-px bg-apple-separator" />
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                disabled={!navState.canBack}
                onClick={navigateBack}
                aria-label="返回上次位置"
                title={`返回上次位置 (${formatShortcutDisplay(shortcuts.navBack)})`}
                className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-30"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!navState.canForward}
                onClick={navigateForward}
                aria-label="前进"
                title={`前进 (${formatShortcutDisplay(shortcuts.navForward)})`}
                className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-30"
              >
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        )}

        <div className="mx-0.5 h-4 w-px bg-apple-separator" />

        <button
          type="button"
          onClick={() => {
            setSearchOpen((v) => !v)
            setTimeout(() => searchInputRef.current?.focus(), 0)
          }}
          aria-label="页内搜索"
          title={`页内搜索 (${formatShortcutDisplay(shortcuts.findInPdf)})`}
          className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
            searchOpen
              ? 'bg-apple-fill-tertiary text-apple-primary'
              : 'apple-btn-ghost'
          }`}
        >
          <Search className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => applyAnchoredScale(scaleRef.current - 0.3)}
          aria-label="缩小"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title={`缩小 (${formatShortcutDisplay(shortcuts.zoomOut)})`}
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>

        {editingZoom ? (
          <input
            ref={zoomInputRef}
            value={zoomDraft}
            onChange={(e) => setZoomDraft(e.target.value)}
            onMouseDown={(e) => e.stopPropagation()}
            onBlur={commitZoomEdit}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                commitZoomEdit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setEditingZoom(false)
              }
            }}
            aria-label="编辑缩放系数"
            className="apple-input h-7 w-14 rounded-full px-1 text-center font-mono text-[12px] tabular-nums"
          />
        ) : (
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={startEditingZoom}
            title="点击编辑缩放系数（支持输入如 150、150% 或 1.5）"
            className="apple-btn-ghost h-7 min-w-[46px] rounded-full px-1.5 text-center font-mono text-[12px] tabular-nums"
          >
            {Math.round(scale * 100)}%
          </button>
        )}

        <button
          type="button"
          onClick={() => applyAnchoredScale(scaleRef.current + 0.3)}
          aria-label="放大"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title={`放大 (${formatShortcutDisplay(shortcuts.zoomIn)})`}
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={handleFitWidth}
          aria-label="适应页宽"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title={`适应页宽 (${formatShortcutDisplay(shortcuts.fitWidth)})`}
        >
          <MoveHorizontal className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Subtle Floating Status Hint Pill when Snip Mode or Indexing */}
      {(snipMode || indexing) && (
        <div className="apple-glass-pill pointer-events-none absolute left-1/2 top-14 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full px-3.5 py-1 text-[12px] text-apple-label-secondary">
          {indexing ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-label-secondary" />
              <span>正在建立全文索引...</span>
            </>
          ) : (
            <span>
              拖拽框选公式、架构图或实验表格 · 按 {formatShortcutDisplay(shortcuts.cancelAction)} 退出
            </span>
          )}
        </div>
      )}

      {/* Liquid Glass Floating Ctrl+F Search Pill */}
      {searchOpen && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          className="apple-glass-pill absolute right-4 top-14 z-30 flex items-center gap-1.5 rounded-full px-3.5 py-1.5"
        >
          <Search className="h-3.5 w-3.5 text-apple-label-tertiary" />
          <input
            ref={searchInputRef}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpToSearchMatch(e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setSearchOpen(false)
              }
            }}
            placeholder="搜索全文..."
            className="w-44 bg-transparent text-[13px] text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
          />
          {normalizedSearch && (
            <span className="min-w-[44px] text-center font-mono text-[11px] tabular-nums text-apple-label-secondary">
              {searchMatches.length > 0 ? `${activeMatchIdx + 1}/${searchMatches.length}` : '0/0'}
            </span>
          )}
          <button
            type="button"
            disabled={searchMatches.length === 0}
            onClick={() => jumpToSearchMatch(activeMatchIdx - 1)}
            aria-label="上一个匹配"
            className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full disabled:opacity-30"
            title="上一个 (Shift + Enter)"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={searchMatches.length === 0}
            onClick={() => jumpToSearchMatch(activeMatchIdx + 1)}
            aria-label="下一个匹配"
            className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full disabled:opacity-30"
            title="下一个 (Enter)"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(false)}
            aria-label="关闭搜索"
            className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full"
            title="关闭 (Esc)"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Draggable Picture-in-Picture Floating Snips */}
      <FloatingSnipLayer
        snips={floatingSnips}
        onJumpToPage={(pageNum) => requestJumpToPage(pageNum)}
        onClose={removeFloatingSnip}
      />

      {/* Scrollable PDF Canvas Area */}
      <div
        ref={scrollContainerRef}
        onMouseDown={() => {
          // Clicking blank PDF area clears PDF highlight focus & selection while keeping right chat panel open
          if (focusedHighlightId) setFocusedHighlightId(null)
        }}
        className="flex-1 overflow-auto"
      >
        {loading ? (
          <div className="flex h-full flex-col items-center justify-center text-apple-label-secondary">
            <Loader2 className="mb-2 h-6 w-6 animate-spin text-apple-accent-text" />
            <div className="text-[13px]">熊二大人正在为你展开 PDF...</div>
          </div>
        ) : loadError ? (
          <div className="flex h-full flex-col items-center justify-center text-apple-danger">
            <div className="text-[13px] font-medium">{loadError}</div>
          </div>
        ) : pdfDoc ? (
          <div className="w-fit min-w-full px-6 pb-8 pt-16">
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
              <PdfPageView
                key={`${paper.id}-page-${pageNum}`}
                pdfDoc={pdfDoc}
                pageNumber={pageNum}
                scale={scale}
                renderScale={renderScale}
                snipMode={snipMode}
                threads={threadsByPage.get(pageNum) ?? []}
                focusedThreadId={focusedHighlightId}
                flashingThreadId={flashingThreadId}
                searchQuery={normalizedSearch}
                activeSearchMatchIndex={
                  activeSearchMatch?.pageNumber === pageNum
                    ? activeSearchMatch.matchIndexOnPage
                    : null
                }
                searchJumpNonce={searchJumpNonce}
                pendingRects={
                  pendingSelection?.pageNumber === pageNum &&
                  pendingSelection.selectionType === 'region'
                    ? pendingSelection.rects
                    : undefined
                }
                onSelectThread={(id) => {
                  setFocusedHighlightId(id)
                  onSelectThread(id)
                }}
                onCancelSnipClick={() => {
                  setSnipMode(false)
                  setPendingSelection(null)
                }}
                onCreateSelection={setPendingSelection}
                onVisible={handlePageVisible}
                registerPageRef={registerPageRef}
              />
            ))}
          </div>
        ) : null}
      </div>

      {/* Liquid Glass Floating Selection Action Popover */}
      {pendingSelection && (
        <div
          ref={popoverRef}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            left: Math.max(
              16,
              Math.min(
                window.innerWidth - (overlapsExistingAnchor ? 320 : 560),
                pendingSelection.anchorX - (overlapsExistingAnchor ? 140 : 240)
              )
            ),
            top: Math.max(70, Math.min(window.innerHeight - 90, pendingSelection.anchorY))
          }}
          className="apple-glass-pill fixed z-40 flex flex-wrap items-center gap-1 rounded-full p-1.5"
        >
          {!overlapsExistingAnchor && (
            <>
              <button
                type="button"
                onClick={() => void handleTriggerAction(undefined, 'technical', true)}
                className="apple-btn-primary flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
              >
                <Sparkles className="h-3.5 w-3.5" />
                深度拆解
              </button>
              <button
                type="button"
                onClick={() => void handleTriggerAction('formula', 'technical', true)}
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-primary"
              >
                <Sigma className="h-3.5 w-3.5 text-apple-label-secondary" />
                公式推导
              </button>
              <button
                type="button"
                onClick={() => void handleTriggerAction(undefined, 'implementation', true)}
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-primary"
              >
                <Code2 className="h-3.5 w-3.5 text-apple-label-secondary" />
                实现视角
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setModelPickerOpen((v) => !v)}
                  aria-label="选择本次对话模型"
                  title={
                    selectedPendingModel
                      ? `本次对话模型：${selectedPendingModel.name}（点击切换，不改动全局默认）`
                      : pendingSelection.selectionType === 'region'
                        ? '暂无支持视觉的模型（请在设置中配置）'
                        : '点击选择本次对话模型'
                  }
                  className={`relative flex h-7 items-center gap-0.5 rounded-full bg-transparent px-1.5 transition hover:bg-apple-hover ${
                    isPendingModelOverridden || modelPickerOpen
                      ? 'text-apple-accent-text'
                      : 'text-apple-label-secondary hover:text-apple-primary'
                  }`}
                >
                  <Bot className="h-3.5 w-3.5" />
                  <ChevronDown className="h-2.5 w-2.5 opacity-65" />
                  {isPendingModelOverridden && (
                    <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-apple-accent" />
                  )}
                </button>
                {modelPickerOpen && (
                  <div className="absolute bottom-full left-1/2 z-50 mb-2 w-60 -translate-x-1/2 overflow-hidden rounded-2xl border border-apple-separator-strong bg-apple-elevated py-1 shadow-apple-lg">
                    <div className="border-b border-apple-separator px-3 py-1.5 text-[11px] font-medium text-apple-label-tertiary">
                      {pendingSelection.selectionType === 'region'
                        ? '本次对话模型（仅视觉模型）'
                        : '本次对话模型（不改全局）'}
                    </div>
                    {eligiblePendingModels.length === 0 ? (
                      <div className="px-3 py-2.5 text-[12px] text-apple-danger">
                        {pendingSelection.selectionType === 'region'
                          ? '暂无支持视觉的模型，请先在设置中勾选视觉能力'
                          : '尚未配置模型'}
                      </div>
                    ) : (
                      <div className="max-h-48 overflow-y-auto p-1">
                        {eligiblePendingModels.map((p) => {
                          const isSelected = selectedPendingModel?.id === p.id
                          return (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => {
                                setPendingProfileId(p.id)
                                setModelPickerOpen(false)
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] ${
                                isSelected ? 'apple-source-row-active' : 'apple-source-row'
                              }`}
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium">{p.name}</div>
                                <div className="truncate font-mono text-[11px] font-normal text-apple-label-tertiary">
                                  {p.modelId}
                                </div>
                              </div>
                              {isSelected && (
                                <Check className="h-3.5 w-3.5 shrink-0 text-apple-accent-text" />
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
          {pendingSelection.selectedText.trim() && (
            <>
              {!overlapsExistingAnchor && <div className="mx-0.5 h-4 w-px bg-apple-separator" />}
              <button
                type="button"
                onClick={() => void handleCopySelection()}
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-primary"
                title="复制选中的文字"
              >
                <Copy className="h-3.5 w-3.5 text-apple-label-secondary" />
                复制
              </button>
            </>
          )}
          {activeThreadId && (
            <>
              <div className="mx-0.5 h-4 w-px bg-apple-separator" />
              <button
                type="button"
                onClick={() => void handleAttachToActiveThread()}
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-primary"
                title="把此处公式/图表/段落追加到右侧正在进行的追问线程，方便跨页对照提问"
              >
                <Link2 className="h-3.5 w-3.5 text-apple-label-secondary" />
                追加引用
              </button>
            </>
          )}
          {pendingSelection.selectionType === 'region' && pendingSelection.imageDataUrl && (
            <>
              <div className="mx-0.5 h-4 w-px bg-apple-separator" />
              <button
                type="button"
                onClick={() => {
                  if (!pendingSelection.imageDataUrl) return
                  addFloatingSnip({
                    pageNumber: pendingSelection.pageNumber,
                    imageDataUrl: pendingSelection.imageDataUrl,
                    label: pendingSelection.selectedText.slice(0, 24) || undefined
                  })
                  setPendingSelection(null)
                  setSnipMode(false)
                }}
                className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium text-apple-primary"
                title="将此公式/图表悬浮固定在阅读区，边翻页边对照"
              >
                <PictureInPicture2 className="h-3.5 w-3.5 text-apple-label-secondary" />
                悬浮贴图
              </button>
            </>
          )}
          <div className="mx-0.5 h-4 w-px bg-apple-separator" />
          <button
            type="button"
            onClick={() => void handleTriggerAction(undefined, 'technical', false)}
            className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
            title="仅保存高亮锚点，稍后再拆解"
          >
            <Bookmark className="h-3.5 w-3.5" />
            仅高亮
          </button>
        </div>
      )}
    </div>
  )
}
