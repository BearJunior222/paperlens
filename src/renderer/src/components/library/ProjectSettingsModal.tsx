import React, { useEffect, useState } from 'react'
import { Layers, Loader2, Settings, Trash2, X } from 'lucide-react'
import type { ProjectRecord, SaveProjectInput } from '@shared/types'

export const PROJECT_COLORS = [
  '#007AFF', // Apple System Blue
  '#32ADE6', // Apple System Cyan
  '#34C759', // Apple System Green
  '#FF9500', // Apple System Orange
  '#AF52DE', // Apple System Purple
  '#FF2D55' // Apple System Pink
]

const PROJECT_PERSONA_PRESETS = [
  {
    label: 'DL / PyTorch 熟手',
    text: '我熟悉 PyTorch、Transformer、注意力机制、反向传播与常见优化器。请跳过基础概念科普，直接讲本文的增量创新点、数学推导跳步、张量维度对齐与复现工程细节。'
  },
  {
    label: '算法与数学推导导向',
    text: '请重点保持数学严谨性：明确每个符号的域与维度，补全公式省略的中间推导步骤，并用小规模具体数值例子验证直观含义。'
  },
  {
    label: '跨方向速通',
    text: '本课题属于我相对不熟悉的子领域，请在严谨拆解的同时用简洁直观的类比补齐必要的前置概念。'
  }
]

interface ProjectSettingsModalProps {
  open: boolean
  project: ProjectRecord | null
  defaultColorIndex?: number
  globalPersona: string
  onClose: () => void
  onSave: (input: SaveProjectInput) => Promise<ProjectRecord>
  onRequestDelete?: (project: ProjectRecord) => void
}

export const ProjectSettingsModal: React.FC<ProjectSettingsModalProps> = ({
  open,
  project,
  defaultColorIndex = 0,
  globalPersona,
  onClose,
  onSave,
  onRequestDelete
}) => {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [color, setColor] = useState(PROJECT_COLORS[0])
  const [readerPersona, setReaderPersona] = useState('')
  const [showGlobalRef, setShowGlobalRef] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    if (project) {
      setName(project.name)
      setDescription(project.description)
      setColor(project.color || PROJECT_COLORS[0])
      setReaderPersona(project.readerPersona ?? '')
    } else {
      setName('')
      setDescription('')
      setColor(PROJECT_COLORS[defaultColorIndex % PROJECT_COLORS.length])
      setReaderPersona('')
    }
    setShowGlobalRef(false)
  }, [open, project, defaultColorIndex])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose])

  if (!open) return null

  const isEditing = Boolean(project)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    try {
      await onSave({
        id: project?.id,
        name: name.trim(),
        description: description.trim(),
        color,
        readerPersona
      })
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      onClick={onClose}
      className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-4 pt-12"
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={isEditing ? '项目设置' : '新建研究项目'}
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        className="apple-sheet flex max-h-[calc(100vh-5rem)] w-full max-w-[580px] flex-col overflow-hidden rounded-[22px] text-apple-primary"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-apple-separator bg-apple-window/65 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              style={{ backgroundColor: color }}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] text-white shadow-sm"
            >
              <Settings className="h-3.5 w-3.5" />
            </span>
            <h3 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">
              {isEditing ? `项目设置 · ${project!.name}` : '新建研究项目'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭项目设置"
            className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-full"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable macOS Inset Grouped Sections */}
        <div className="flex-1 space-y-5 overflow-y-auto bg-apple-window p-5">
          {/* Group 1: Basic Info */}
          <section>
            <h4 className="mb-2 px-1 text-[12px] font-semibold text-apple-label-secondary">
              基本信息
            </h4>
            <div className="apple-grouped-card space-y-4 p-4">
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-apple-label-secondary">
                  项目名称
                </label>
                <input
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：Diffusion 架构调研 / LLM 长上下文"
                  className="apple-input h-9 w-full rounded-xl px-3 text-[13px]"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-apple-label-secondary">
                  项目简介（可选）
                </label>
                <textarea
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="记录本课题的阅读目标、核心对比维度..."
                  className="apple-input w-full resize-none rounded-xl px-3 py-2 text-[13px] leading-relaxed"
                />
              </div>

              <div className="flex items-center justify-between gap-4 pt-0.5">
                <span className="text-[12px] font-medium text-apple-label-secondary">
                  项目标识色
                </span>
                <div className="flex items-center gap-2.5">
                  {PROJECT_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColor(c)}
                      aria-label={`选择标识色 ${c}`}
                      style={{ backgroundColor: c }}
                      className={`h-6 w-6 rounded-full transition ${
                        color === c
                          ? 'scale-110 ring-2 ring-apple-primary ring-offset-2 ring-offset-apple-elevated'
                          : 'opacity-75 hover:opacity-100'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </div>
          </section>

          {/* Group 2: Project Reader Persona */}
          <section>
            <div className="mb-2 flex items-center justify-between px-1">
              <h4 className="text-[12px] font-semibold text-apple-label-secondary">
                项目专属偏好提示词
              </h4>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowGlobalRef((v) => !v)}
                  className={`flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition ${
                    showGlobalRef
                      ? 'bg-apple-fill-tertiary text-apple-primary'
                      : 'apple-btn-ghost text-apple-label-secondary'
                  }`}
                  title="查看全局偏好提示词（只读参考）"
                >
                  <Layers className="h-3 w-3" />
                  全局偏好参考
                </button>
                {readerPersona && (
                  <button
                    type="button"
                    onClick={() => setReaderPersona('')}
                    className="apple-btn-ghost h-6 rounded-full px-2 text-[11px] text-apple-label-tertiary hover:text-apple-danger"
                  >
                    清空
                  </button>
                )}
              </div>
            </div>

            <div className="apple-grouped-card space-y-3 p-4">
              <p className="text-[12px] leading-relaxed text-apple-label-secondary">
                对该项目及旗下所有文件夹内的文献统一生效（文件夹仅用于目录分层，不隔离设置），并与全局偏好叠加使用。
              </p>

              {showGlobalRef && (
                <div className="rounded-xl border border-apple-separator bg-apple-window/65 p-3 text-[12px]">
                  <div className="mb-1 text-[11px] font-semibold text-apple-label-tertiary">
                    当前全局偏好（只读）
                  </div>
                  <div className="whitespace-pre-wrap leading-relaxed text-apple-primary">
                    {globalPersona.trim() || '（全局偏好为空）'}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap gap-1.5">
                {PROJECT_PERSONA_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setReaderPersona(preset.text)}
                    className="apple-btn-secondary h-7 rounded-full px-3 text-[11.5px] font-medium text-apple-label-secondary hover:text-apple-primary"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <textarea
                rows={4}
                value={readerPersona}
                onChange={(e) => setReaderPersona(e.target.value)}
                placeholder="例如：本课题重点关注 KV Cache 压缩率、延迟与精度权衡，拆解时请突出显存复杂度和实验基线对比..."
                className="apple-input w-full resize-none rounded-xl px-3 py-2 text-[12.5px] leading-relaxed"
              />
            </div>
          </section>

          {/* Group 3: Danger Zone (Edit mode only) */}
          {isEditing && project && onRequestDelete && (
            <section>
              <h4 className="mb-2 px-1 text-[12px] font-semibold text-apple-label-secondary">
                危险操作
              </h4>
              <div className="apple-grouped-card flex items-center justify-between gap-4 p-4">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-apple-primary">删除此研究项目</div>
                  <div className="mt-0.5 text-[11.5px] text-apple-label-tertiary">
                    仅删除项目及其文件夹目录，项目内的文献与笔记会安全保留在「未归类」中。
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onRequestDelete(project)
                  }}
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-apple-danger-soft px-3.5 text-[12px] font-medium text-apple-danger transition hover:opacity-90"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除项目
                </button>
              </div>
            </section>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-apple-separator bg-apple-window/80 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="apple-btn-secondary h-8 rounded-full px-4 text-[12px] font-medium"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving || !name.trim()}
            className="apple-btn-primary flex h-8 items-center gap-1.5 rounded-full px-5 text-[12px] font-medium disabled:opacity-45"
          >
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {isEditing ? '保存项目设置' : '创建项目'}
          </button>
        </div>
      </form>
    </div>
  )
}
