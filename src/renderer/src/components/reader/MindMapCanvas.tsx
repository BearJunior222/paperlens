import React, { useCallback, useMemo, useRef, useState } from 'react'
import { Check, Copy, Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import type { MindMapNode } from '@shared/types'

interface MindMapCanvasProps {
  root: MindMapNode
  onJumpToPage?: (pageNumber: number) => void
}

const BRANCH_COLORS = [
  '#007AFF', // Apple System Blue
  '#34C759', // Apple System Green
  '#FF9500', // Apple System Orange
  '#AF52DE', // Apple System Purple
  '#32ADE6', // Apple System Cyan
  '#FF2D55' // Apple System Pink
]

interface LayoutNode {
  node: MindMapNode
  depth: number
  branchColor: string
  x: number
  y: number
  width: number
  height: number
  hasChildren: boolean
  isCollapsed: boolean
  parent?: LayoutNode
}

function estimateTextWidth(text: string, fontSize: number): number {
  let units = 0
  for (const ch of text) {
    units += ch.charCodeAt(0) > 255 ? 1.02 : 0.56
  }
  return Math.ceil(units * fontSize)
}

function toMermaidText(root: MindMapNode): string {
  const clean = (s: string) =>
    s
      .replace(/[\r\n]+/g, ' ')
      .replace(/[()[\]{}"`<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const lines = ['mindmap', `  root((${clean(root.label) || 'Paper'}))`]
  const emit = (nodes: MindMapNode[] | undefined, depth: number) => {
    if (!nodes) return
    const pad = '  '.repeat(depth)
    for (const n of nodes) {
      const label = clean(n.label)
      if (!label) continue
      lines.push(`${pad}${label}${n.pageNumber ? ` p.${n.pageNumber}` : ''}`)
      emit(n.children, depth + 1)
    }
  }
  emit(root.children, 2)
  return lines.join('\n')
}

function computeHorizontalTreeLayout(
  root: MindMapNode,
  collapsedIds: Set<string>
): { nodes: LayoutNode[]; width: number; height: number } {
  const H_GAP = 54
  const V_GAP = 14
  const PADDING = 48

  const measureBox = (node: MindMapNode, depth: number): { width: number; height: number } => {
    const fontSize = depth === 0 ? 14 : depth === 1 ? 13 : 12
    const pageExtra = node.pageNumber ? 38 : 0
    const textW = estimateTextWidth(node.label, fontSize)
    const width = Math.max(depth === 0 ? 140 : 108, Math.min(300, textW + 28 + pageExtra))
    const height = depth === 0 ? 44 : depth === 1 ? 36 : 32
    return { width, height }
  }

  // Recursive subtree height calculation
  const subtreeHeights = new Map<string, number>()
  const calcHeight = (node: MindMapNode, depth: number): number => {
    const box = measureBox(node, depth)
    const children = collapsedIds.has(node.id) ? [] : (node.children ?? [])
    if (children.length === 0) {
      subtreeHeights.set(node.id, box.height)
      return box.height
    }
    let total = 0
    for (let i = 0; i < children.length; i++) {
      if (i > 0) total += V_GAP
      total += calcHeight(children[i], depth + 1)
    }
    const h = Math.max(box.height, total)
    subtreeHeights.set(node.id, h)
    return h
  }

  const totalTreeHeight = calcHeight(root, 0)
  const nodes: LayoutNode[] = []
  let maxX = 0

  const place = (
    node: MindMapNode,
    depth: number,
    x: number,
    topY: number,
    branchColor: string,
    parent?: LayoutNode
  ) => {
    const box = measureBox(node, depth)
    const subH = subtreeHeights.get(node.id) ?? box.height
    const y = topY + subH / 2 - box.height / 2
    const rawChildren = node.children ?? []
    const isCollapsed = collapsedIds.has(node.id)

    const layoutNode: LayoutNode = {
      node,
      depth,
      branchColor,
      x,
      y,
      width: box.width,
      height: box.height,
      hasChildren: rawChildren.length > 0,
      isCollapsed,
      parent
    }
    nodes.push(layoutNode)
    maxX = Math.max(maxX, x + box.width)

    if (!isCollapsed && rawChildren.length > 0) {
      let childrenTotalH = 0
      for (let i = 0; i < rawChildren.length; i++) {
        if (i > 0) childrenTotalH += V_GAP
        childrenTotalH += subtreeHeights.get(rawChildren[i].id) ?? 32
      }
      let curY = topY + (subH - childrenTotalH) / 2
      for (let i = 0; i < rawChildren.length; i++) {
        const child = rawChildren[i]
        const childColor = depth === 0 ? BRANCH_COLORS[i % BRANCH_COLORS.length] : branchColor
        const childSubH = subtreeHeights.get(child.id) ?? 32
        place(child, depth + 1, x + box.width + H_GAP, curY, childColor, layoutNode)
        curY += childSubH + V_GAP
      }
    }
  }

  place(root, 0, PADDING, PADDING, BRANCH_COLORS[0])

  return {
    nodes,
    width: maxX + PADDING + 40,
    height: totalTreeHeight + PADDING * 2
  }
}

export const MindMapCanvas: React.FC<MindMapCanvasProps> = ({ root, onJumpToPage }) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const [copiedMermaid, setCopiedMermaid] = useState(false)

  const layout = useMemo(
    () => computeHorizontalTreeLayout(root, collapsedIds),
    [root, collapsedIds]
  )

  const toggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleResetView = useCallback(() => {
    const el = containerRef.current
    if (!el) {
      setZoom(1)
      setPan({ x: 0, y: 0 })
      return
    }
    const fitScale = Math.min(
      1,
      Math.max(0.55, Math.min((el.clientWidth - 24) / layout.width, (el.clientHeight - 24) / layout.height))
    )
    setZoom(Number(fitScale.toFixed(2)))
    setPan({
      x: Math.max(0, (el.clientWidth - layout.width * fitScale) / 2),
      y: Math.max(0, (el.clientHeight - layout.height * fitScale) / 2)
    })
  }, [layout.width, layout.height])

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault()
    const factor = e.deltaY < 0 ? 1.1 : 0.91
    setZoom((z) => Math.max(0.45, Math.min(2.2, Number((z * factor).toFixed(2)))))
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('[data-mm-interactive="true"]')) return
    setDragging(true)
    dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !dragOriginRef.current) return
    setPan({
      x: dragOriginRef.current.panX + (e.clientX - dragOriginRef.current.x),
      y: dragOriginRef.current.panY + (e.clientY - dragOriginRef.current.y)
    })
  }

  const handlePointerUp = () => {
    setDragging(false)
    dragOriginRef.current = null
  }

  const handleCopyMermaid = () => {
    void navigator.clipboard.writeText(toMermaidText(root))
    setCopiedMermaid(true)
    setTimeout(() => setCopiedMermaid(false), 1600)
  }

  return (
    <div
      ref={containerRef}
      onWheel={handleWheel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      className={`relative h-full w-full overflow-hidden rounded-2xl border border-apple-separator bg-apple-content ${
        dragging ? 'cursor-grabbing select-none' : 'cursor-grab'
      }`}
    >
      {/* Floating Liquid Glass Mind Map Controls */}
      <div
        data-mm-interactive="true"
        className="apple-glass-pill absolute right-3 top-3 z-20 flex items-center gap-1 rounded-full px-1.5 py-1 text-[12px]"
      >
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.45, Number((z - 0.15).toFixed(2))))}
          aria-label="缩小思维导图"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title="缩小"
        >
          <ZoomOut className="h-3.5 w-3.5" />
        </button>
        <span className="min-w-[44px] text-center font-mono text-[11px] tabular-nums text-apple-label-secondary">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
          aria-label="放大思维导图"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title="放大"
        >
          <ZoomIn className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={handleResetView}
          aria-label="适配视图"
          className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          title="适配居中"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
        <div className="mx-0.5 h-4 w-px bg-apple-separator" />
        <button
          type="button"
          onClick={handleCopyMermaid}
          className="apple-btn-ghost flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium"
          title="复制为 Mermaid 思维导图代码"
        >
          {copiedMermaid ? (
            <Check className="h-3 w-3 text-apple-success" />
          ) : (
            <Copy className="h-3 w-3 text-apple-label-secondary" />
          )}
          {copiedMermaid ? '已复制' : 'Mermaid'}
        </button>
      </div>

      {/* Subtle Bottom Hint */}
      <div className="pointer-events-none absolute bottom-3 left-3 z-10 rounded-full bg-apple-fill-tertiary/90 px-3 py-1 text-[11px] text-apple-label-secondary">
        滚轮缩放 · 拖拽平移 · 点击带页码节点跳转 PDF · 点击分支圆点折叠/展开
      </div>

      <svg width="100%" height="100%" className="block">
        <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
          {/* Smooth Cubic Bezier Branch Edges */}
          {layout.nodes.map((item) => {
            if (!item.parent) return null
            const sx = item.parent.x + item.parent.width
            const sy = item.parent.y + item.parent.height / 2
            const tx = item.x
            const ty = item.y + item.height / 2
            const midX = sx + (tx - sx) * 0.52
            return (
              <path
                key={`edge-${item.node.id}`}
                d={`M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`}
                fill="none"
                stroke={item.branchColor}
                strokeOpacity={item.depth === 1 ? 0.55 : 0.35}
                strokeWidth={item.depth === 1 ? 2 : 1.5}
              />
            )
          })}

          {/* Nodes */}
          {layout.nodes.map((item) => {
            const clickablePage =
              typeof item.node.pageNumber === 'number' &&
              item.node.pageNumber >= 1 &&
              Boolean(onJumpToPage)
            const isRoot = item.depth === 0
            const isBranch = item.depth === 1

            return (
              <g
                key={item.node.id}
                transform={`translate(${item.x}, ${item.y})`}
                data-mm-interactive="true"
              >
                <g
                  onClick={() => {
                    if (clickablePage && item.node.pageNumber && onJumpToPage) {
                      onJumpToPage(item.node.pageNumber)
                    }
                  }}
                  className={clickablePage ? 'cursor-pointer' : ''}
                >
                  <title>
                    {item.node.label}
                    {item.node.note ? `\n${item.node.note}` : ''}
                    {clickablePage ? `\n点击跳转到第 ${item.node.pageNumber} 页` : ''}
                  </title>
                  <rect
                    width={item.width}
                    height={item.height}
                    rx={isRoot ? 14 : 10}
                    fill={isRoot ? '#0071E3' : 'var(--bg-elevated)'}
                    stroke={isRoot ? '#0071E3' : isBranch ? item.branchColor : 'var(--separator-strong)'}
                    strokeWidth={isBranch ? 1.4 : 1}
                    strokeOpacity={isBranch ? 0.72 : 1}
                  />
                  {!isRoot && (
                    <rect
                      x={0}
                      y={6}
                      width={3.5}
                      height={item.height - 12}
                      rx={2}
                      fill={item.branchColor}
                    />
                  )}
                  <text
                    x={isRoot ? 14 : 12}
                    y={item.height / 2 + 4.5}
                    fontSize={isRoot ? 13.5 : isBranch ? 12.5 : 12}
                    fontWeight={isRoot || isBranch ? 600 : 400}
                    fill={isRoot ? '#ffffff' : 'var(--label-primary)'}
                    style={{ fontFamily: 'inherit' }}
                  >
                    {item.node.label.length > 22
                      ? `${item.node.label.slice(0, 21)}…`
                      : item.node.label}
                  </text>

                  {item.node.pageNumber && (
                    <g transform={`translate(${item.width - 36}, ${item.height / 2 - 9})`}>
                      <rect
                        width={28}
                        height={18}
                        rx={9}
                        fill={isRoot ? 'rgba(255,255,255,0.22)' : 'var(--fill-tertiary)'}
                      />
                      <text
                        x={14}
                        y={12.5}
                        textAnchor="middle"
                        fontSize={10}
                        fontWeight={600}
                        fill={isRoot ? '#ffffff' : 'var(--label-secondary)'}
                        style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}
                      >
                        p.{item.node.pageNumber}
                      </text>
                    </g>
                  )}
                </g>

                {/* Branch Collapse/Expand Handle */}
                {item.hasChildren && !isRoot && (
                  <g
                    transform={`translate(${item.width + 10}, ${item.height / 2})`}
                    onClick={(e) => {
                      e.stopPropagation()
                      toggleCollapse(item.node.id)
                    }}
                    className="cursor-pointer"
                  >
                    <circle
                      r={8}
                      fill="var(--bg-elevated)"
                      stroke={item.branchColor}
                      strokeWidth={1.3}
                    />
                    <text
                      x={0}
                      y={3.5}
                      textAnchor="middle"
                      fontSize={11}
                      fontWeight={700}
                      fill={item.branchColor}
                    >
                      {item.isCollapsed ? '+' : '−'}
                    </text>
                  </g>
                )}
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}
