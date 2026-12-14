import React, { useState } from 'react'
import { Crosshair, GripHorizontal, X } from 'lucide-react'
import type { FloatingSnip } from '../../store/useAppStore'

interface FloatingSnipCardProps {
  snip: FloatingSnip
  index: number
  onJumpToPage: (pageNumber: number) => void
  onClose: (id: string) => void
}

const FloatingSnipCard: React.FC<FloatingSnipCardProps> = ({
  snip,
  index,
  onJumpToPage,
  onClose
}) => {
  const [pos, setPos] = useState<{ x: number; y: number }>({
    x: 20 + index * 24,
    y: 52 + index * 24
  })
  const [width, setWidth] = useState<number>(360)

  const handleDragStart = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startY = e.clientY
    const origX = pos.x
    const origY = pos.y

    const onMove = (ev: MouseEvent) => {
      setPos({
        x: Math.max(8, origX + (ev.clientX - startX)),
        y: Math.max(40, origY + (ev.clientY - startY))
      })
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const handleResizeStart = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const origWidth = width

    const onMove = (ev: MouseEvent) => {
      setWidth(Math.max(180, Math.min(760, origWidth + (ev.clientX - startX))))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      style={{ left: pos.x, top: pos.y, width }}
      className="apple-glass absolute z-30 flex flex-col overflow-hidden rounded-2xl"
    >
      {/* Compact macOS HUD Drag Header */}
      <div
        onMouseDown={handleDragStart}
        className="flex cursor-grab items-center justify-between border-b border-apple-separator px-2.5 py-1.5 active:cursor-grabbing"
      >
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-apple-label-secondary">
          <GripHorizontal className="h-3.5 w-3.5 text-apple-label-tertiary" />
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => onJumpToPage(snip.pageNumber)}
            className="apple-btn-ghost flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums hover:text-apple-accent-text"
            title={`跳转到第 ${snip.pageNumber} 页`}
          >
            <Crosshair className="h-3 w-3" />
            p.{snip.pageNumber}
          </button>
          {snip.label && (
            <span className="max-w-[160px] truncate text-[11px] text-apple-label-tertiary">
              {snip.label}
            </span>
          )}
        </div>
        <button
          type="button"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => onClose(snip.id)}
          aria-label="关闭悬浮贴图"
          className="flex h-6 w-6 items-center justify-center rounded-md text-apple-label-tertiary transition hover:bg-apple-danger-soft hover:text-apple-danger"
          title="关闭悬浮贴图"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Snipped Formula / Diagram Image */}
      <div className="relative bg-white p-1.5">
        <img
          src={snip.imageDataUrl}
          alt={`p.${snip.pageNumber} 悬浮贴图`}
          draggable={false}
          className="block w-full select-none rounded-lg object-contain"
        />
        {/* Bottom-Right Resize Grip */}
        <div
          onMouseDown={handleResizeStart}
          title="拖拽调整大小"
          className="absolute bottom-1 right-1 h-3.5 w-3.5 cursor-nwse-resize rounded-br"
        >
          <svg
            viewBox="0 0 12 12"
            className="h-full w-full text-apple-label-tertiary transition hover:text-apple-accent-text"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <path d="M4 11L11 4M8 11L11 8" />
          </svg>
        </div>
      </div>
    </div>
  )
}

interface FloatingSnipLayerProps {
  snips: FloatingSnip[]
  onJumpToPage: (pageNumber: number) => void
  onClose: (id: string) => void
}

export const FloatingSnipLayer: React.FC<FloatingSnipLayerProps> = ({
  snips,
  onJumpToPage,
  onClose
}) => {
  if (snips.length === 0) return null
  return (
    <div className="pointer-events-none absolute inset-0 z-30 overflow-hidden">
      {snips.map((snip, idx) => (
        <div key={snip.id} className="pointer-events-auto">
          <FloatingSnipCard
            snip={snip}
            index={idx}
            onJumpToPage={onJumpToPage}
            onClose={onClose}
          />
        </div>
      ))}
    </div>
  )
}
