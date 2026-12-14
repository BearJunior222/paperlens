import React, { useMemo, useState } from 'react'
import { Bookmark, ChevronLeft, ListTree, Pin, Plus, Sigma, Trash2 } from 'lucide-react'
import { CONTENT_KIND_META, type BreakdownThread, type PaperRecord } from '@shared/types'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmModal } from '../common/ConfirmModal'

interface LeftSidebarProps {
  paper: PaperRecord
  threads: BreakdownThread[]
  activeThreadId: string | null
  onSelectThread: (threadId: string) => void
  onCollapse?: () => void
  collapseTitle?: string
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  paper,
  threads,
  activeThreadId,
  onSelectThread,
  onCollapse,
  collapseTitle
}) => {
  const { requestJumpToPage, updatePaperNotations, updateThreadMeta, deleteThread } = useAppStore()

  const [tab, setTab] = useState<'threads' | 'outline' | 'notations'>('threads')
  const [onlyPinned, setOnlyPinned] = useState(false)
  const [pendingDeleteThread, setPendingDeleteThread] = useState<BreakdownThread | null>(null)

  // Manual notation quick add form
  const [newSymbol, setNewSymbol] = useState('')
  const [newDimension, setNewDimension] = useState('')
  const [newMeaning, setNewMeaning] = useState('')

  const visibleThreads = useMemo(
    () => (onlyPinned ? threads.filter((t) => t.pinned) : threads),
    [threads, onlyPinned]
  )

  const handleAddNotation = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newSymbol.trim() || !newMeaning.trim()) return
    const next = [
      ...paper.notations,
      {
        symbol: newSymbol.trim(),
        meaning: newMeaning.trim(),
        dimension: newDimension.trim() || undefined,
        source: 'manual' as const
      }
    ]
    await updatePaperNotations(paper.id, next)
    setNewSymbol('')
    setNewDimension('')
    setNewMeaning('')
  }

  const handleRemoveNotation = async (idx: number) => {
    const next = paper.notations.filter((_, i) => i !== idx)
    await updatePaperNotations(paper.id, next)
  }

  return (
    <div className="apple-sidebar-pane flex h-full flex-col overflow-hidden rounded-2xl">
      {/* macOS Pill Segmented Control Tabs + Inline Collapse Arrow */}
      <div className="flex items-center gap-1.5 border-b border-apple-separator p-2.5">
        <div className="apple-segmented grid min-w-0 flex-1 grid-cols-3 text-[12px] font-medium">
          <button
            type="button"
            onClick={() => setTab('threads')}
            className={`flex h-7 items-center justify-center gap-1 rounded-full transition ${
              tab === 'threads'
                ? 'apple-segmented-active'
                : 'text-apple-label-secondary hover:text-apple-primary'
            }`}
          >
            <Bookmark className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate tabular-nums">拆解 {threads.length}</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('outline')}
            className={`flex h-7 items-center justify-center gap-1 rounded-full transition ${
              tab === 'outline'
                ? 'apple-segmented-active'
                : 'text-apple-label-secondary hover:text-apple-primary'
            }`}
          >
            <ListTree className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">目录</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('notations')}
            className={`flex h-7 items-center justify-center gap-1 rounded-full transition ${
              tab === 'notations'
                ? 'apple-segmented-active'
                : 'text-apple-label-secondary hover:text-apple-primary'
            }`}
          >
            <Sigma className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate tabular-nums">符号 {paper.notations.length}</span>
          </button>
        </div>

        {onCollapse && (
          <button
            type="button"
            onClick={onCollapse}
            aria-label="隐藏左侧栏"
            title={collapseTitle ?? '隐藏左侧栏'}
            className="apple-btn-ghost flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-apple-label-tertiary transition active:scale-[0.94] motion-reduce:transition-none"
          >
            <ChevronLeft className="h-4 w-4" strokeWidth={1.8} />
          </button>
        )}
      </div>

      {/* Tab Body */}
      <div className="flex-1 overflow-y-auto p-2.5">
        {tab === 'threads' && (
          <div>
            <div className="mb-2 flex items-center justify-end px-1">
              <button
                type="button"
                onClick={() => setOnlyPinned((v) => !v)}
                className={`flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                  onlyPinned
                    ? 'bg-apple-warning-soft text-apple-warning'
                    : 'text-apple-label-tertiary hover:bg-apple-hover hover:text-apple-primary'
                }`}
              >
                <Pin className="h-3 w-3" />
                仅看置顶
              </button>
            </div>

            {visibleThreads.length === 0 ? (
              <div className="rounded-xl border border-dashed border-apple-separator-strong p-4 text-center text-[12px] text-apple-label-tertiary">
                {onlyPinned ? '暂无置顶拆解' : '划选原文，拜请熊二大人开讲'}
              </div>
            ) : (
              <div className="space-y-1">
                {visibleThreads.map((t) => {
                  const active = t.id === activeThreadId
                  const meta = CONTENT_KIND_META[t.contentKind]
                  const attCount = t.attachments?.length ?? 0
                  return (
                    <div
                      key={t.id}
                      onClick={() => onSelectThread(t.id)}
                      className={`cursor-pointer rounded-xl border border-transparent p-2.5 transition-colors ${
                        active
                          ? 'bg-apple-fill-tertiary'
                          : 'bg-transparent hover:bg-apple-hover'
                      }`}
                    >
                      <div className="mb-1 flex h-5 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span
                            style={{ backgroundColor: t.color }}
                            className="h-2 w-2 shrink-0 rounded-full"
                          />
                          {t.selectionType === 'chat' ? (
                            <span className="truncate rounded-full bg-apple-fill-secondary px-1.5 py-0.5 text-[11px] font-medium leading-none text-apple-label-secondary">
                              全文对话{attCount > 0 ? ` · +${attCount}引用` : ''}
                            </span>
                          ) : (
                            <span className="truncate text-[11px] font-medium tabular-nums text-apple-label-secondary">
                              p.{t.pageNumber} · {meta.label}
                              {attCount > 0 ? ` · +${attCount}引用` : ''}
                            </span>
                          )}
                        </div>
                        <div className="flex h-5 w-11 shrink-0 items-center justify-end gap-0.5">
                          {active ? (
                            <>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void updateThreadMeta(t.id, { pinned: !t.pinned })
                                }}
                                aria-label={t.pinned ? '取消置顶' : '置顶对话'}
                                className={`flex h-5 w-5 items-center justify-center rounded transition ${
                                  t.pinned
                                    ? 'bg-apple-warning-soft text-apple-warning'
                                    : 'text-apple-label-tertiary hover:bg-apple-elevated hover:text-apple-primary'
                                }`}
                                title={t.pinned ? '取消置顶' : '置顶对话'}
                              >
                                <Pin className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setPendingDeleteThread(t)
                                }}
                                aria-label="删除此对话"
                                className="flex h-5 w-5 items-center justify-center rounded text-apple-label-tertiary transition hover:bg-apple-danger-soft hover:text-apple-danger"
                                title="删除此对话"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </>
                          ) : (
                            t.pinned && (
                              <span className="inline-flex h-5 w-5 items-center justify-center text-apple-warning">
                                <Pin className="h-3 w-3" />
                              </span>
                            )
                          )}
                        </div>
                      </div>
                      <div className="line-clamp-2 text-[13px] font-medium leading-snug text-apple-primary">
                        {t.title}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'outline' && (
          <div>
            {paper.outline.length === 0 ? (
              <div className="rounded-xl border border-dashed border-apple-separator-strong p-4 text-center text-[12px] text-apple-label-tertiary">
                无目录
              </div>
            ) : (
              <div className="space-y-0.5">
                {paper.outline.map((node, idx) => (
                  <button
                    type="button"
                    key={`${node.title}-${idx}`}
                    onClick={() => {
                      if (node.pageNumber) requestJumpToPage(node.pageNumber)
                    }}
                    style={{ paddingLeft: `${8 + (node.level - 1) * 12}px` }}
                    className="apple-source-row flex w-full items-center justify-between gap-2 rounded-lg py-1.5 pr-2 text-left text-[13px]"
                  >
                    <span className="truncate">{node.title}</span>
                    {node.pageNumber && (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                        p.{node.pageNumber}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === 'notations' && (
          <div className="space-y-3">
            <form
              onSubmit={handleAddNotation}
              className="space-y-1.5 rounded-xl border border-apple-separator bg-apple-content p-2.5"
            >
              <div className="grid grid-cols-2 gap-1.5">
                <input
                  value={newSymbol}
                  onChange={(e) => setNewSymbol(e.target.value)}
                  placeholder="符号（如 d_k）"
                  className="apple-input h-8 w-full rounded-lg px-2 font-mono text-[12px]"
                />
                <input
                  value={newDimension}
                  onChange={(e) => setNewDimension(e.target.value)}
                  placeholder="维度（如 [B,L,D]）"
                  className="apple-input h-8 w-full rounded-lg px-2 font-mono text-[12px]"
                />
              </div>
              <input
                value={newMeaning}
                onChange={(e) => setNewMeaning(e.target.value)}
                placeholder="含义说明"
                className="apple-input h-8 w-full rounded-lg px-2.5 text-[12px]"
              />
              <button
                type="submit"
                disabled={!newSymbol.trim() || !newMeaning.trim()}
                className="apple-btn-primary flex h-8 w-full items-center justify-center gap-1 rounded-lg text-[12px] font-medium disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                添加符号
              </button>
            </form>

            <div className="space-y-1.5">
              {paper.notations.map((n, idx) => (
                <div
                  key={`${n.symbol}-${idx}`}
                  className="group flex items-start justify-between gap-2 rounded-xl border border-apple-separator bg-apple-content p-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[12px] font-semibold text-apple-accent-text">
                        {n.symbol}
                      </span>
                      {n.dimension && (
                        <span className="rounded bg-apple-secondary px-1.5 py-0.5 font-mono text-[11px] text-apple-label-secondary">
                          {n.dimension}
                        </span>
                      )}
                      {n.firstPage && (
                        <button
                          type="button"
                          onClick={() => requestJumpToPage(n.firstPage!)}
                          className="font-mono text-[11px] tabular-nums text-apple-label-tertiary hover:text-apple-accent-text"
                        >
                          p.{n.firstPage}
                        </button>
                      )}
                    </div>
                    <div className="mt-0.5 text-[12px] leading-snug text-apple-label-secondary">
                      {n.meaning}
                    </div>
                    {n.notes && (
                      <div className="mt-0.5 text-[11px] text-apple-label-tertiary">{n.notes}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemoveNotation(idx)}
                    aria-label={`删除符号 ${n.symbol}`}
                    className="flex h-6 w-6 items-center justify-center rounded-md text-apple-label-tertiary opacity-0 transition hover:bg-apple-danger-soft hover:text-apple-danger group-hover:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <ConfirmModal
        open={Boolean(pendingDeleteThread)}
        title="确认删除此对话？"
        description={`将删除「${pendingDeleteThread?.title ?? ''}」及其全部追问记录与关联引用，删除后无法恢复。`}
        onCancel={() => setPendingDeleteThread(null)}
        onConfirm={() => {
          const targetId = pendingDeleteThread?.id
          setPendingDeleteThread(null)
          if (targetId) {
            void deleteThread(targetId)
          }
        }}
      />
    </div>
  )
}
