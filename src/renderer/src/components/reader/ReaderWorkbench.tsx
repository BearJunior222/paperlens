import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  GitBranch,
  PanelLeft,
  PanelRight,
  Pin,
  Settings
} from 'lucide-react'
import type { PaperRecord } from '@shared/types'
import {
  formatShortcutDisplay,
  hasOpenModalDialog,
  isEditableEventTarget,
  matchesShortcut
} from '@shared/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { PdfWorkbench } from '../pdf/PdfWorkbench'
import { BreakdownThreadPanel } from '../companion/BreakdownThreadPanel'
import { LeftSidebar } from './LeftSidebar'
import { PaperDigestModal } from './PaperDigestModal'

interface ReaderWorkbenchProps {
  paper: PaperRecord
}

export const ReaderWorkbench: React.FC<ReaderWorkbenchProps> = ({ paper }) => {
  const {
    appSettings,
    settingsOpen,
    projects,
    threads,
    draftFullPaperChat,
    activeThreadId,
    selectThread,
    closePaper,
    setSettingsOpen,
    requestJumpToPage,
    requestFocusFollowUp,
    exportPaperMarkdown,
    modelProfiles
  } = useAppStore()
  const shortcuts = appSettings.shortcuts

  const paperProject = paper.projectId
    ? (projects.find((p) => p.id === paper.projectId) ?? null)
    : null

  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(true)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const [digestModalOpen, setDigestModalOpen] = useState(false)
  const [rightWidth, setRightWidth] = useState(460)
  const [snipMode, setSnipMode] = useState(false)
  const [currentPage, setCurrentPage] = useState(paper.lastReadPage || 1)
  const [totalPages, setTotalPages] = useState(paper.pageCount || 0)
  const [scale, setScale] = useState(1.25)
  const [pageInput, setPageInput] = useState('')

  const prevThreadCountRef = useRef(threads.length)
  useEffect(() => {
    if (threads.length > prevThreadCountRef.current) {
      setRightOpen(true)
    }
    prevThreadCountRef.current = threads.length
  }, [threads.length])

  useEffect(() => {
    if (draftFullPaperChat) {
      setRightOpen(true)
    }
  }, [draftFullPaperChat])

  // Reader-level shortcuts: toggle left/right sidebars & focus follow-up composer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || hasOpenModalDialog()) return
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey
      if (isEditableEventTarget(e.target) && !hasModifier) return

      if (matchesShortcut(e, shortcuts.toggleLeftSidebar)) {
        e.preventDefault()
        setLeftOpen((v) => !v)
        return
      }
      if (matchesShortcut(e, shortcuts.toggleRightSidebar)) {
        e.preventDefault()
        setRightOpen((v) => !v)
        return
      }
      if (matchesShortcut(e, shortcuts.focusFollowUp)) {
        e.preventDefault()
        setRightOpen(true)
        requestFocusFollowUp()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, shortcuts, requestFocusFollowUp])

  const activeThread =
    (draftFullPaperChat && activeThreadId === draftFullPaperChat.id
      ? draftFullPaperChat
      : threads.find((t) => t.id === activeThreadId)) ?? null

  const startResizeRight = (e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = rightWidth

    const onMove = (ev: MouseEvent) => {
      const delta = startX - ev.clientX
      setRightWidth(Math.max(360, Math.min(720, startWidth + delta)))
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const handlePageJumpSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const num = Number.parseInt(pageInput, 10)
    if (!Number.isNaN(num) && num >= 1 && (totalPages === 0 || num <= totalPages)) {
      requestJumpToPage(num)
    }
    setPageInput('')
  }

  return (
    <div className="apple-canvas flex h-full flex-col text-apple-primary">
      {/* Integrated 44px Frameless Reader Titlebar (Dynamic Safe Overlay Inset) */}
      <header className="apple-titlebar-safe flex shrink-0 items-center justify-between gap-3">
        <div className="apple-no-drag flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={closePaper}
            className="apple-btn-ghost flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            文献库
          </button>
          <div className="mx-0.5 h-3.5 w-px shrink-0 bg-apple-separator" />
          <button
            type="button"
            onClick={() => setLeftOpen((v) => !v)}
            aria-label={leftOpen ? '隐藏左侧栏' : '展开左侧栏'}
            aria-pressed={leftOpen}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
              leftOpen
                ? 'bg-apple-fill-tertiary text-apple-primary hover:bg-apple-hover'
                : 'apple-btn-ghost text-apple-label-secondary hover:text-apple-primary'
            }`}
            title={
              leftOpen
                ? `隐藏左侧栏 (${formatShortcutDisplay(shortcuts.toggleLeftSidebar)})`
                : `展开左侧栏 (${formatShortcutDisplay(shortcuts.toggleLeftSidebar)})`
            }
          >
            <PanelLeft className="h-[15px] w-[15px]" strokeWidth={1.85} />
          </button>
          <h2
            className="ml-1 min-w-0 truncate text-[13px] font-semibold tracking-[-0.01em] text-apple-primary"
            title={paper.title}
          >
            {paper.title}
          </h2>
          {paperProject && (
            <span className="ml-1 hidden shrink-0 items-center gap-1.5 rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[11px] font-medium text-apple-label-secondary lg:inline-flex">
              <span
                style={{ backgroundColor: paperProject.color }}
                className="h-1.5 w-1.5 shrink-0 rounded-full"
              />
              {paperProject.name}
            </span>
          )}
        </div>

        <div className="apple-no-drag flex shrink-0 items-center gap-1.5">
          <form
            onSubmit={handlePageJumpSubmit}
            className="flex items-center gap-1 rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[12px] text-apple-label-secondary"
          >
            <input
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              placeholder={String(currentPage)}
              aria-label="页码跳转"
              className="h-6 w-9 bg-transparent text-center font-mono text-[12px] tabular-nums text-apple-primary placeholder:text-apple-primary focus:outline-none"
              title="输入页码回车跳转"
            />
            <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
              / {totalPages || '-'}
            </span>
          </form>

          <div className="mx-0.5 h-3.5 w-px bg-apple-separator" />

          {/* Full-Paper Digest, Mind Map & Related Papers */}
          <button
            type="button"
            onClick={() => setDigestModalOpen(true)}
            className="apple-btn-ghost flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium"
            title="一键全文导读、可跳页思维导图与相关论文发现"
          >
            <GitBranch className="h-3.5 w-3.5" />
            全文导读
          </button>

          {/* Export Obsidian Markdown Menu */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setExportMenuOpen((v) => !v)}
              className="apple-btn-ghost flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium"
              title="导出为 Obsidian 兼容 Markdown 笔记（含截图）"
            >
              <Download className="h-3.5 w-3.5" />
              导出笔记
            </button>

            {exportMenuOpen && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setExportMenuOpen(false)}
                />
                <div className="apple-glass absolute right-0 top-9 z-40 w-52 overflow-hidden rounded-2xl p-1">
                  <button
                    type="button"
                    onClick={() => {
                      setExportMenuOpen(false)
                      void exportPaperMarkdown(paper.id, 'all')
                    }}
                    className="apple-source-row flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[13px]"
                  >
                    <span className="flex items-center gap-2">
                      <Download className="h-3.5 w-3.5 text-apple-label-secondary" />
                      导出全部拆解
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                      {threads.length}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setExportMenuOpen(false)
                      void exportPaperMarkdown(paper.id, 'pinned')
                    }}
                    className="apple-source-row flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-[13px]"
                  >
                    <span className="flex items-center gap-2">
                      <Pin className="h-3.5 w-3.5 text-apple-warning" />
                      仅导出置顶拆解
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                      {threads.filter((t) => t.pinned).length}
                    </span>
                  </button>
                  <div className="my-1 h-px bg-apple-separator" />
                  <button
                    type="button"
                    onClick={async () => {
                      setExportMenuOpen(false)
                      try {
                        const res = await window.api.papers.downloadPdf(paper.id)
                        if (!res.canceled && res.filePath) {
                          useAppStore
                            .getState()
                            .showToast(`已下载原文 PDF 至 ${res.filePath}`, 'success')
                        }
                      } catch (err) {
                        useAppStore
                          .getState()
                          .showToast(
                            err instanceof Error ? err.message : '下载原文 PDF 失败',
                            'error'
                          )
                      }
                    }}
                    className="apple-source-row flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[13px]"
                  >
                    <FileText className="h-3.5 w-3.5 text-apple-label-secondary" />
                    下载原文 PDF
                  </button>
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className={`flex h-7 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition ${
              modelProfiles.length === 0
                ? 'bg-apple-warning-soft text-apple-warning hover:opacity-90'
                : 'apple-btn-ghost'
            }`}
          >
            <Settings className="h-3.5 w-3.5" />
            设置
          </button>

          <div className="mx-0.5 h-3.5 w-px bg-apple-separator" />

          <button
            type="button"
            onClick={() => setRightOpen((v) => !v)}
            aria-label={rightOpen ? '隐藏右侧拆解栏' : '展开右侧拆解栏'}
            aria-pressed={rightOpen}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition ${
              rightOpen
                ? 'bg-apple-fill-tertiary text-apple-primary hover:bg-apple-hover'
                : 'apple-btn-ghost text-apple-label-secondary hover:text-apple-primary'
            }`}
            title={
              rightOpen
                ? `隐藏右侧拆解栏 (${formatShortcutDisplay(shortcuts.toggleRightSidebar)})`
                : `展开右侧拆解栏 (${formatShortcutDisplay(shortcuts.toggleRightSidebar)})`
            }
          >
            <PanelRight className="h-[15px] w-[15px]" strokeWidth={1.85} />
          </button>
        </div>
      </header>

      {/* Floating 3-Pane macOS Tahoe Workspace */}
      <div className="flex min-h-0 flex-1 gap-2 overflow-hidden px-2 pb-2">
        {leftOpen ? (
          <aside className="w-64 shrink-0">
            <LeftSidebar
              paper={paper}
              threads={threads}
              activeThreadId={activeThreadId}
              onSelectThread={(id) => {
                setRightOpen(true)
                void selectThread(id, true)
              }}
              onCollapse={() => setLeftOpen(false)}
              collapseTitle={`隐藏左侧栏 (${formatShortcutDisplay(shortcuts.toggleLeftSidebar)})`}
            />
          </aside>
        ) : (
          <div className="flex w-7 shrink-0 flex-col items-center pt-2.5">
            <button
              type="button"
              onClick={() => setLeftOpen(true)}
              aria-label="展开左侧栏"
              title={`展开左侧栏 (${formatShortcutDisplay(shortcuts.toggleLeftSidebar)})`}
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-lg text-apple-label-tertiary transition active:scale-[0.94] motion-reduce:transition-none"
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.8} />
            </button>
          </div>
        )}

        <main className="relative min-w-0 flex-1 overflow-hidden rounded-2xl border border-apple-separator bg-apple-underpage">
          <PdfWorkbench
            paper={paper}
            threads={threads}
            activeThreadId={activeThreadId}
            onSelectThread={(id) => {
              setRightOpen(true)
              void selectThread(id, false)
            }}
            snipMode={snipMode}
            setSnipMode={setSnipMode}
            currentPage={currentPage}
            setCurrentPage={setCurrentPage}
            totalPages={totalPages}
            setTotalPages={setTotalPages}
            scale={scale}
            setScale={setScale}
          />
        </main>

        {rightOpen ? (
          <>
            {/* Subtle Floating Pill Resize Handle */}
            <div
              onMouseDown={startResizeRight}
              className="group -mx-1 flex w-2 shrink-0 cursor-col-resize items-center justify-center"
              title="拖拽调整拆解面板宽度"
            >
              <div className="h-10 w-1 rounded-full bg-transparent transition group-hover:bg-apple-separator-strong" />
            </div>

            <aside style={{ width: rightWidth }} className="shrink-0">
              <BreakdownThreadPanel
                thread={activeThread}
                onCollapse={() => setRightOpen(false)}
                collapseTitle={`隐藏右侧拆解栏 (${formatShortcutDisplay(shortcuts.toggleRightSidebar)})`}
              />
            </aside>
          </>
        ) : (
          <div className="flex w-7 shrink-0 flex-col items-center pt-2.5">
            <button
              type="button"
              onClick={() => setRightOpen(true)}
              aria-label="展开右侧拆解栏"
              title={`展开右侧拆解栏 (${formatShortcutDisplay(shortcuts.toggleRightSidebar)})`}
              className="apple-btn-ghost flex h-7 w-7 items-center justify-center rounded-lg text-apple-label-tertiary transition active:scale-[0.94] motion-reduce:transition-none"
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.8} />
            </button>
          </div>
        )}
      </div>

      <PaperDigestModal
        open={digestModalOpen}
        paper={paper}
        onClose={() => setDigestModalOpen(false)}
        onJumpToPage={(pageNum) => requestJumpToPage(pageNum)}
      />
    </div>
  )
}
