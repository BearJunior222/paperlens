import React, { useEffect, useRef, useState } from 'react'
import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import type { BreakdownThread, NormalizedRect } from '@shared/types'
import { CONTENT_KIND_META } from '@shared/types'
import { findHitAnchorId, mergeLineRects } from '@shared/pdf-layout'
import { clampNormalizedRect, clientRectsToNormalized } from '../../services/pdf-utils'
import { findMatchesInTextLayer } from '../../services/text-search'

export interface PendingSelection {
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  imageDataUrl?: string | null
  rects: NormalizedRect[]
  anchorX: number
  anchorY: number
}

interface PdfPageViewProps {
  pdfDoc: PDFDocumentProxy
  pageNumber: number
  scale: number
  renderScale: number
  snipMode: boolean
  threads: BreakdownThread[]
  focusedThreadId: string | null
  flashingThreadId: string | null
  searchQuery?: string
  activeSearchMatchIndex?: number | null
  searchJumpNonce?: number
  pendingRects?: NormalizedRect[]
  onSelectThread: (threadId: string) => void
  onCancelSnipClick?: () => void
  onCreateSelection: (selection: PendingSelection) => void
  onVisible?: (pageNumber: number, ratio: number) => void
  registerPageRef?: (pageNumber: number, el: HTMLDivElement | null) => void
}

export const PdfPageView: React.FC<PdfPageViewProps> = React.memo(({
  pdfDoc,
  pageNumber,
  scale,
  renderScale,
  snipMode,
  threads,
  focusedThreadId,
  flashingThreadId,
  searchQuery,
  activeSearchMatchIndex,
  searchJumpNonce,
  pendingRects,
  onSelectThread,
  onCancelSnipClick,
  onCreateSelection,
  onVisible,
  registerPageRef
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textLayerRef = useRef<HTMLDivElement | null>(null)

  const [isNearView, setIsNearView] = useState(pageNumber <= 3)
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792
  })
  const [renderedScale, setRenderedScale] = useState<number>(renderScale)
  const [textLayerVersion, setTextLayerVersion] = useState(0)
  const [searchMatchGroups, setSearchMatchGroups] = useState<NormalizedRect[][]>([])
  const [liveSelectionRects, setLiveSelectionRects] = useState<NormalizedRect[]>([])
  const activeSearchRectRef = useRef<HTMLDivElement | null>(null)
  const renderedScaleRef = useRef<number | null>(null)
  const hasBaseSizeRef = useRef(false)
  const selectingTextRef = useRef(false)
  const dragBoxRef = useRef<{
    startX: number
    startY: number
    curX: number
    curY: number
  } | null>(null)
  const [dragBox, setDragBox] = useState<{
    startX: number
    startY: number
    curX: number
    curY: number
  } | null>(null)

  // Observe visibility for lazy rendering & page number indicator
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    registerPageRef?.(pageNumber, el)

    const renderObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setIsNearView(entry.isIntersecting)
        }
      },
      { rootMargin: '800px 0px' }
    )
    renderObserver.observe(el)

    const currentPageObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          onVisible?.(pageNumber, entry.intersectionRatio)
        }
      },
      { threshold: [0, 0.25, 0.5, 0.75] }
    )
    currentPageObserver.observe(el)

    return () => {
      renderObserver.disconnect()
      currentPageObserver.disconnect()
      registerPageRef?.(pageNumber, null)
    }
  }, [pageNumber, onVisible, registerPageRef])

  // Reset rendered scale tracker when switching PDF documents
  useEffect(() => {
    renderedScaleRef.current = null
    hasBaseSizeRef.current = false
  }, [pdfDoc, pageNumber])

  // Offscreen double-buffered HiDPI rasterization: ZERO blank white flashes during zoom
  useEffect(() => {
    if (!isNearView) return
    if (renderedScaleRef.current === renderScale) return

    let cancelled = false
    let renderTask: RenderTask | null = null
    let textLayerInstance: TextLayer | null = null

    const renderPage = async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber)
        if (cancelled) return

        if (!hasBaseSizeRef.current) {
          const baseVp = page.getViewport({ scale: 1 })
          hasBaseSizeRef.current = true
          setBaseSize({ width: baseVp.width, height: baseVp.height })
        }

        const viewport = page.getViewport({ scale: renderScale })
        const canvas = canvasRef.current
        const textLayerEl = textLayerRef.current
        if (!canvas || !textLayerEl) return

        const dpr = Math.max(window.devicePixelRatio || 1, 2)
        const offscreen = document.createElement('canvas')
        offscreen.width = Math.floor(viewport.width * dpr)
        offscreen.height = Math.floor(viewport.height * dpr)
        const offCtx = offscreen.getContext('2d')
        if (!offCtx) return
        offCtx.setTransform(dpr, 0, 0, dpr, 0, 0)

        renderTask = page.render({ canvasContext: offCtx, viewport })
        await renderTask.promise
        if (cancelled) return

        // Atomic swap to visible canvas within a single JS task (prevents white flash)
        canvas.width = offscreen.width
        canvas.height = offscreen.height
        const visCtx = canvas.getContext('2d')
        if (visCtx) {
          visCtx.setTransform(1, 0, 0, 1, 0, 0)
          visCtx.drawImage(offscreen, 0, 0)
        }

        renderedScaleRef.current = renderScale
        setRenderedScale(renderScale)

        textLayerEl.innerHTML = ''
        textLayerEl.style.setProperty('--scale-factor', String(renderScale))
        const textContent = await page.getTextContent()
        if (cancelled) return

        textLayerInstance = new TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport
        })
        await textLayerInstance.render()
        if (!cancelled) {
          setTextLayerVersion((v) => v + 1)
        }
      } catch (err) {
        const name = err instanceof Error ? err.name : ''
        if (name !== 'RenderingCancelledException') {
          console.error(`PDF page ${pageNumber} render error:`, err)
        }
      }
    }

    void renderPage()

    return () => {
      cancelled = true
      renderTask?.cancel()
      textLayerInstance?.cancel()
    }
  }, [pdfDoc, pageNumber, renderScale, isNearView])

  // Cross-span & cross-line Ctrl+F search match highlighting inside rendered TextLayer
  useEffect(() => {
    const q = (searchQuery ?? '').trim()
    const textLayer = textLayerRef.current
    const container = containerRef.current
    if (!q || !textLayer || !container) {
      setSearchMatchGroups([])
      return
    }
    const containerRect = container.getBoundingClientRect()
    setSearchMatchGroups(findMatchesInTextLayer(textLayer, containerRect, q))
  }, [searchQuery, textLayerVersion, scale])

  // Scroll smoothly directly to the active matched phrase (even within the same page!)
  useEffect(() => {
    if (
      activeSearchMatchIndex === null ||
      activeSearchMatchIndex === undefined ||
      searchMatchGroups.length === 0
    ) {
      return
    }
    requestAnimationFrame(() => {
      activeSearchRectRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
        inline: 'nearest'
      })
    })
  }, [activeSearchMatchIndex, searchJumpNonce, searchMatchGroups.length])

  // Real-time smooth line-merged selection overlay (replaces ragged per-span browser ::selection)
  useEffect(() => {
    if (snipMode || !isNearView) {
      setLiveSelectionRects((prev) => (prev.length > 0 ? [] : prev))
      return
    }

    let rafId: number | null = null

    const syncSelectionRects = () => {
      rafId = null
      const sel = window.getSelection()
      const textLayer = textLayerRef.current
      const container = containerRef.current
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !textLayer || !container) {
        setLiveSelectionRects((prev) => (prev.length > 0 ? [] : prev))
        return
      }

      const range = sel.getRangeAt(0)
      let touchesPage = false
      try {
        touchesPage = range.intersectsNode(textLayer)
      } catch {
        touchesPage =
          textLayer.contains(sel.anchorNode) || textLayer.contains(sel.focusNode)
      }
      if (!touchesPage) {
        setLiveSelectionRects((prev) => (prev.length > 0 ? [] : prev))
        return
      }

      const containerRect = container.getBoundingClientRect()
      if (containerRect.width <= 0 || containerRect.height <= 0) return

      const maxLinePx = containerRect.height * 0.22
      const pageClientRects = Array.from(range.getClientRects()).filter(
        (r) =>
          r.width > 0.5 &&
          r.height > 1 &&
          r.height < maxLinePx &&
          r.right > containerRect.left &&
          r.left < containerRect.right &&
          r.bottom > containerRect.top &&
          r.top < containerRect.bottom
      )

      if (pageClientRects.length === 0) {
        setLiveSelectionRects((prev) => (prev.length > 0 ? [] : prev))
        return
      }

      const normalized = clientRectsToNormalized(pageClientRects, containerRect)
      const merged = mergeLineRects(normalized)
      setLiveSelectionRects(merged)
    }

    const onSelectionChange = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(syncSelectionRects)
      }
    }

    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [snipMode, isNearView, scale, textLayerVersion])

  // Handle native text selection inside this page (even if mouseup happens outside page bounds)
  const finalizeTextSelection = () => {
    if (snipMode) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed) return
    const text = sel.toString().replace(/\s+/g, ' ').trim()
    if (text.length < 2) return

    const container = containerRef.current
    const textLayer = textLayerRef.current
    if (!container || !textLayer) return
    if (!textLayer.contains(sel.anchorNode) && !textLayer.contains(sel.focusNode)) return

    const range = sel.getRangeAt(0)
    const clientRects = Array.from(range.getClientRects())
    const containerRect = container.getBoundingClientRect()
    const normalized = clientRectsToNormalized(clientRects, containerRect)
    if (normalized.length === 0) return

    const bounding = range.getBoundingClientRect()
    onCreateSelection({
      pageNumber,
      selectionType: 'text',
      selectedText: text,
      rects: normalized,
      anchorX: bounding.left + bounding.width / 2,
      anchorY: bounding.bottom + 8
    })
  }

  const handleTextMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (snipMode || e.button !== 0) return
    selectingTextRef.current = true
    const downX = e.clientX
    const downY = e.clientY

    const onWindowMouseUp = (ev: MouseEvent) => {
      window.removeEventListener('mouseup', onWindowMouseUp)
      if (!selectingTextRef.current) return
      selectingTextRef.current = false

      const movedDist = Math.hypot(ev.clientX - downX, ev.clientY - downY)
      // Wait a microtask so browser finishes updating Selection
      setTimeout(() => {
        const sel = window.getSelection()
        const selectedStr = sel && !sel.isCollapsed ? sel.toString().trim() : ''
        if (selectedStr) {
          finalizeTextSelection()
          return
        }

        // Plain click without dragging text -> hit-test saved highlights / region boxes
        if (movedDist < 5 && containerRef.current && threads.length > 0) {
          const rect = containerRef.current.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            const nx = (ev.clientX - rect.left) / rect.width
            const ny = (ev.clientY - rect.top) / rect.height
            const hitId = findHitAnchorId(
              threads.map((t) => ({
                id: t.id,
                rects: t.selectionType === 'text' ? mergeLineRects(t.rects) : t.rects
              })),
              nx,
              ny
            )
            if (hitId) {
              onSelectThread(hitId)
            }
          }
        }
      }, 0)
    }
    window.addEventListener('mouseup', onWindowMouseUp)
  }

  // Handle rubber-band region snipping (with global mousemove/mouseup so edge drags never drop)
  const finalizeSnipBox = (
    box: { startX: number; startY: number; curX: number; curY: number },
    clientX: number
  ) => {
    if (!containerRef.current || !canvasRef.current) return

    const left = Math.min(box.startX, box.curX)
    const top = Math.min(box.startY, box.curY)
    const width = Math.abs(box.curX - box.startX)
    const height = Math.abs(box.curY - box.startY)

    if (width < 18 || height < 14) {
      // Plain single click in snip mode cancels snipping cleanly
      onCancelSnipClick?.()
      return
    }

    const containerRect = containerRef.current.getBoundingClientRect()
    const normRect = clampNormalizedRect({
      x: left / containerRect.width,
      y: top / containerRect.height,
      w: width / containerRect.width,
      h: height / containerRect.height
    })

    // Crop crisp image capped at 1280px max edge and encoded as lossless PNG
    // (universal vision-gateway compatibility + sharp LaTeX subscripts + compact white-bg compression)
    const srcCanvas = canvasRef.current
    const sx = Math.round(normRect.x * srcCanvas.width)
    const sy = Math.round(normRect.y * srcCanvas.height)
    const sw = Math.max(1, Math.round(normRect.w * srcCanvas.width))
    const sh = Math.max(1, Math.round(normRect.h * srcCanvas.height))

    const MAX_SNIP_DIM = 1280
    const downscale = Math.min(1, MAX_SNIP_DIM / Math.max(sw, sh))
    const dstW = Math.max(1, Math.round(sw * downscale))
    const dstH = Math.max(1, Math.round(sh * downscale))

    const cropCanvas = document.createElement('canvas')
    cropCanvas.width = dstW
    cropCanvas.height = dstH
    const cropCtx = cropCanvas.getContext('2d')
    let imageDataUrl: string | null = null
    if (cropCtx) {
      cropCtx.fillStyle = '#ffffff'
      cropCtx.fillRect(0, 0, dstW, dstH)
      cropCtx.imageSmoothingEnabled = true
      cropCtx.imageSmoothingQuality = 'high'
      cropCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, dstW, dstH)
      // Store compact high-quality WebP on disk (~70% smaller than raw PNG); main process normalizes to PNG for strict vision APIs
      const webpUrl = cropCanvas.toDataURL('image/webp', 0.9)
      imageDataUrl = webpUrl.startsWith('data:image/webp')
        ? webpUrl
        : cropCanvas.toDataURL('image/png')
    }

    // Collect underlying text inside the snipped box as helpful fallback/context
    const extractedTokens: string[] = []
    if (textLayerRef.current) {
      const boxClientLeft = containerRect.left + left
      const boxClientTop = containerRect.top + top
      const boxClientRight = boxClientLeft + width
      const boxClientBottom = boxClientTop + height

      const spans = textLayerRef.current.querySelectorAll('span')
      spans.forEach((span) => {
        const sr = span.getBoundingClientRect()
        const intersects =
          sr.right >= boxClientLeft &&
          sr.left <= boxClientRight &&
          sr.bottom >= boxClientTop &&
          sr.top <= boxClientBottom
        if (intersects && span.textContent?.trim()) {
          extractedTokens.push(span.textContent.trim())
        }
      })
    }

    onCreateSelection({
      pageNumber,
      selectionType: 'region',
      selectedText: extractedTokens.join(' ').replace(/\s+/g, ' ').trim(),
      imageDataUrl,
      rects: [normRect],
      anchorX: clientX,
      anchorY: Math.min(window.innerHeight - 80, containerRect.top + top + height + 10)
    })
  }

  const handleSnipMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!snipMode || e.button !== 0) return
    e.preventDefault()
    const container = containerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const initial = { startX: x, startY: y, curX: x, curY: y }
    dragBoxRef.current = initial
    setDragBox(initial)

    const onWindowMouseMove = (ev: MouseEvent) => {
      if (!dragBoxRef.current || !containerRef.current) return
      const r = containerRef.current.getBoundingClientRect()
      const cx = Math.max(0, Math.min(r.width, ev.clientX - r.left))
      const cy = Math.max(0, Math.min(r.height, ev.clientY - r.top))
      const next = { ...dragBoxRef.current, curX: cx, curY: cy }
      dragBoxRef.current = next
      setDragBox(next)
    }

    const onWindowMouseUp = (ev: MouseEvent) => {
      window.removeEventListener('mousemove', onWindowMouseMove)
      window.removeEventListener('mouseup', onWindowMouseUp)
      const finished = dragBoxRef.current
      dragBoxRef.current = null
      setDragBox(null)
      if (finished) {
        finalizeSnipBox(finished, ev.clientX)
      }
    }

    window.addEventListener('mousemove', onWindowMouseMove)
    window.addEventListener('mouseup', onWindowMouseUp)
  }

  const displayWidth = Math.round(baseSize.width * scale)
  const displayHeight = Math.round(baseSize.height * scale)
  const textLayerRatio = renderedScale > 0 ? scale / renderedScale : 1

  return (
    <div className="mx-auto mb-5 w-fit text-center">
      <div
        ref={containerRef}
        onMouseDown={handleTextMouseDown}
        style={{ width: displayWidth, height: displayHeight }}
        className="apple-pdf-sheet relative shrink-0 overflow-hidden rounded-lg bg-white text-left"
      >
        <canvas ref={canvasRef} className="block h-full w-full" />

        {/* PDF.js Text Layer (smoothly scaled during zoom transition) */}
        <div
          ref={textLayerRef}
          style={
            Math.abs(textLayerRatio - 1) > 0.001
              ? {
                  transform: `scale(${textLayerRatio})`,
                  transformOrigin: '0 0',
                  width: `${100 / textLayerRatio}%`,
                  height: `${100 / textLayerRatio}%`
                }
              : undefined
          }
          className={`pdf-text-layer ${snipMode ? 'pointer-events-none select-none' : ''}`}
        />

        {/* Smooth Merged Live Text Selection Bars */}
        {liveSelectionRects.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-[3]">
            {liveSelectionRects.map((r, idx) => (
              <div
                key={`live-sel-${idx}`}
                style={{
                  left: `${r.x * 100}%`,
                  top: `${r.y * 100}%`,
                  width: `${r.w * 100}%`,
                  height: `${r.h * 100}%`,
                  backgroundColor: 'var(--selection-bg)'
                }}
                className="absolute rounded-[3px] mix-blend-multiply"
              />
            ))}
          </div>
        )}

        {/* Ctrl+F Search Match Highlights (grouped per logical match) */}
        {searchMatchGroups.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-[3]">
            {searchMatchGroups.map((group, matchIdx) => {
              const clampedActive =
                activeSearchMatchIndex !== null && activeSearchMatchIndex !== undefined
                  ? Math.min(activeSearchMatchIndex, searchMatchGroups.length - 1)
                  : -1
              const isCurrent = matchIdx === clampedActive
              return group.map((r, rectIdx) => (
                <div
                  key={`search-${matchIdx}-${rectIdx}`}
                  ref={isCurrent && rectIdx === 0 ? activeSearchRectRef : undefined}
                  style={{
                    left: `${r.x * 100}%`,
                    top: `${r.y * 100}%`,
                    width: `${r.w * 100}%`,
                    height: `${r.h * 100}%`
                  }}
                  className={`absolute rounded-[2px] mix-blend-multiply ${
                    isCurrent
                      ? 'bg-orange-400/75 ring-1 ring-orange-600'
                      : 'bg-amber-300/60'
                  }`}
                />
              ))
            })}
          </div>
        )}

        {/* Saved Thread Anchor Highlights (pointer-events-none so underlying text stays selectable) */}
        <div className="pointer-events-none absolute inset-0 z-[3]">
          {[...threads]
            .sort((a, b) =>
              a.selectionType === b.selectionType ? 0 : a.selectionType === 'region' ? -1 : 1
            )
            .map((thread) => {
              const isFocused = thread.id === focusedThreadId
              const isFlashing = thread.id === flashingThreadId
              const kindMeta = CONTENT_KIND_META[thread.contentKind]
              const displayRects =
                thread.selectionType === 'text' ? mergeLineRects(thread.rects) : thread.rects

              return displayRects.map((r, idx) => {
                const isRegion = thread.selectionType === 'region'
                return (
                  <div
                    key={`${thread.id}-${idx}`}
                    style={{
                      left: `${r.x * 100}%`,
                      top: `${r.y * 100}%`,
                      width: `${r.w * 100}%`,
                      height: `${r.h * 100}%`,
                      backgroundColor: isRegion
                        ? isFocused
                          ? `${thread.color}14`
                          : `${thread.color}08`
                        : isFocused
                          ? `${thread.color}26`
                          : `${thread.color}16`,
                      borderColor: isRegion
                        ? isFocused
                          ? thread.color
                          : `${thread.color}99`
                        : isFocused
                          ? thread.color
                          : 'transparent'
                    }}
                    className={`pointer-events-none absolute transition ${
                      isRegion
                        ? 'rounded border-[1.5px] border-dashed'
                        : 'rounded-[2px] mix-blend-multiply border-b-2'
                    } ${isFlashing ? 'animate-anchor-pulse' : ''}`}
                  >
                    {idx === 0 && isRegion && (
                      <span
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation()
                          onSelectThread(thread.id)
                        }}
                        style={{ backgroundColor: thread.color }}
                        className="pointer-events-auto absolute -top-5 left-0 cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium text-white shadow-sm opacity-90 hover:opacity-100"
                        title={`点击查看拆解与追问：${thread.title}`}
                      >
                        {kindMeta.label}
                      </span>
                    )}
                  </div>
                )
              })
            })}
        </div>

        {/* Interactive Area Snip Layer */}
        {snipMode && (
          <div
            onMouseDown={handleSnipMouseDown}
            className="absolute inset-0 z-[4] cursor-crosshair bg-black/[0.02]"
          >
            {dragBox && (
              <div
                style={{
                  left: Math.min(dragBox.startX, dragBox.curX),
                  top: Math.min(dragBox.startY, dragBox.curY),
                  width: Math.abs(dragBox.curX - dragBox.startX),
                  height: Math.abs(dragBox.curY - dragBox.startY)
                }}
                className="absolute rounded-md border-2 border-apple-accent bg-apple-accent-soft shadow-sm"
              />
            )}
          </div>
        )}

        {/* Active Pending Snip Preview Box */}
        {pendingRects && pendingRects.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-[5]">
            {pendingRects.map((r, i) => (
              <div
                key={`pending-${i}`}
                style={{
                  left: `${r.x * 100}%`,
                  top: `${r.y * 100}%`,
                  width: `${r.w * 100}%`,
                  height: `${r.h * 100}%`
                }}
                className="absolute rounded-md border-2 border-apple-accent bg-apple-accent-soft shadow-sm"
              />
            ))}
          </div>
        )}
      </div>
      <div className="mt-2 font-mono text-[11px] font-medium tabular-nums text-apple-label-tertiary">
        第 {pageNumber} 页
      </div>
    </div>
  )
})
PdfPageView.displayName = 'PdfPageView'
