import React, { useEffect } from 'react'
import { createPortal } from 'react-dom'

interface ConfirmModalProps {
  open: boolean
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  description,
  confirmLabel = '确认删除',
  cancelLabel = '取消',
  danger = true,
  onConfirm,
  onCancel
}) => {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onCancel])

  if (!open) return null

  return createPortal(
    <div
      onClick={(e) => {
        e.stopPropagation()
        onCancel()
      }}
      className="apple-backdrop fixed inset-0 z-[60] flex items-center justify-center p-4 pt-12"
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="apple-sheet w-full max-w-[290px] rounded-[20px] p-5 text-center"
      >
        <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">{title}</h3>
        <p className="mt-2 line-clamp-4 text-[13px] leading-relaxed text-apple-label-secondary">
          {description}
        </p>
        <div className="mt-5 grid grid-cols-2 gap-2.5">
          <button
            type="button"
            autoFocus={danger}
            onClick={onCancel}
            className="apple-btn-secondary h-8 rounded-xl px-3 text-[13px] font-medium"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className={`h-8 rounded-xl px-3 text-[13px] font-medium text-white shadow-sm transition active:scale-[0.985] ${
              danger
                ? 'bg-apple-danger-fill hover:opacity-90'
                : 'apple-btn-primary'
            }`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
