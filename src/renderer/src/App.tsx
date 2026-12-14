import React, { useEffect, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Info,
  Languages,
  Loader2,
  RotateCcw,
  X
} from 'lucide-react'
import { hasOpenModalDialog, isEditableEventTarget, matchesShortcut } from '@shared/shortcuts'
import { useAppStore } from './store/useAppStore'
import { LibraryView } from './components/library/LibraryView'
import { ReaderWorkbench } from './components/reader/ReaderWorkbench'
import { ModelSettingsModal } from './components/settings/ModelSettingsModal'

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, message: '' }
  }

  static getDerivedStateFromError(error: Error): { hasError: boolean; message: string } {
    return { hasError: true, message: error?.message || '界面渲染异常' }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex h-full w-full items-center justify-center bg-apple-window p-6 text-apple-primary">
          <div className="apple-sheet max-w-md rounded-2xl p-6 text-center">
            <AlertCircle className="mx-auto mb-3 h-8 w-8 text-apple-danger" />
            <h2 className="text-[15px] font-semibold">界面遇到临时异常</h2>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-apple-label-secondary">
              {this.state.message}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="apple-btn-primary mt-4 inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-[12.5px] font-medium"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              恢复界面
            </button>
            <p className="mt-3 text-[11px] text-apple-label-tertiary">如反复出现请重启客户端。</p>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export const App: React.FC = () => {
  const {
    init,
    papers,
    activePaperId,
    appSettings,
    settingsOpen,
    setSettingsOpen,
    handleStreamEvent,
    babeldocJob,
    handleBabelDocProgress,
    cancelBabelDocJobs,
    toast,
    clearToast
  } = useAppStore()

  const [babeldocCollapsed, setBabeldocCollapsed] = useState(false)

  useEffect(() => {
    void init()
    const unsubscribeStream = window.api.ai.onStream((event) => {
      handleStreamEvent(event)
    })
    const unsubscribeBabelDoc = window.api.babeldoc?.onProgress((event) => {
      handleBabelDocProgress(event)
    })
    return () => {
      unsubscribeStream()
      unsubscribeBabelDoc?.()
    }
  }, [init, handleStreamEvent, handleBabelDocProgress])

  // Global openSettings shortcut (default Ctrl+,); guard bare single keys when typing in inputs
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (settingsOpen || hasOpenModalDialog()) return
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey
      if (isEditableEventTarget(e.target) && !hasModifier) return

      if (matchesShortcut(e, appSettings.shortcuts.openSettings)) {
        e.preventDefault()
        setSettingsOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [settingsOpen, appSettings.shortcuts.openSettings, setSettingsOpen])

  const activePaper = activePaperId ? papers.find((p) => p.id === activePaperId) ?? null : null
  const isBabeldocActive = Boolean(
    babeldocJob &&
      (babeldocJob.stage === 'queued' ||
        babeldocJob.stage === 'downloading' ||
        babeldocJob.stage === 'translating' ||
        babeldocJob.stage === 'importing')
  )

  return (
    <AppErrorBoundary>
      <div className="relative h-full w-full overflow-hidden">
        {activePaper ? <ReaderWorkbench paper={activePaper} /> : <LibraryView />}

        <ModelSettingsModal />

        {/* Global Non-Blocking Background BabelDOC Translation Indicator (Minimizable Liquid Glass) */}
        {isBabeldocActive && babeldocJob && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed bottom-5 right-5 z-[65] flex justify-end select-none"
          >
            {babeldocCollapsed ? (
              <button
                type="button"
                onClick={() => setBabeldocCollapsed(false)}
                title={`后台翻译中：${babeldocJob.title}（点击展开详情）`}
                className="apple-glass pointer-events-auto flex items-center gap-2 rounded-full border border-apple-hairline px-3.5 py-2 text-[12px] font-medium text-apple-primary shadow-lg transition hover:opacity-95"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-accent-text" />
                <span>后台翻译</span>
                <span className="font-mono text-[11px] tabular-nums text-apple-secondary">
                  {typeof babeldocJob.percent === 'number'
                    ? `${babeldocJob.percent}%`
                    : `${babeldocJob.queueIndex}/${babeldocJob.queueTotal}`}
                </span>
              </button>
            ) : (
              <div className="apple-glass pointer-events-auto w-[320px] rounded-2xl border border-apple-hairline px-3.5 py-3 shadow-lg">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-apple-accent/12 text-apple-accent-text">
                      <Languages className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[12px] font-semibold text-apple-primary">
                          BabelDOC 后台翻译中
                        </span>
                        <span className="rounded-full bg-apple-fill-tertiary px-1.5 py-0.5 text-[10px] font-medium text-apple-secondary">
                          {babeldocJob.queueIndex} / {babeldocJob.queueTotal}
                        </span>
                      </div>
                      <p
                        className="mt-0.5 truncate text-[11px] text-apple-secondary"
                        title={babeldocJob.title}
                      >
                        {babeldocJob.title}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setBabeldocCollapsed(true)}
                      aria-label="收起翻译进度卡片"
                      title="收起为迷你胶囊（继续在后台运行）"
                      className="apple-btn-ghost flex h-6 w-6 items-center justify-center rounded-full text-apple-secondary"
                    >
                      <ChevronDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void cancelBabelDocJobs()}
                      className="apple-btn-ghost rounded-full px-2 py-0.5 text-[11px] font-medium text-apple-danger hover:bg-apple-danger/10"
                    >
                      取消
                    </button>
                  </div>
                </div>

                <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-apple-tertiary">
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-apple-accent-text" />
                    <span className="truncate">{babeldocJob.message}</span>
                  </span>
                  {typeof babeldocJob.percent === 'number' && (
                    <span className="shrink-0 font-mono text-[10.5px] font-medium text-apple-secondary">
                      {babeldocJob.percent}%
                    </span>
                  )}
                </div>

                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-apple-fill-tertiary">
                  <div
                    className="h-full rounded-full bg-apple-accent transition-all duration-300"
                    style={{
                      width:
                        typeof babeldocJob.percent === 'number'
                          ? `${Math.max(6, Math.min(100, babeldocJob.percent))}%`
                          : babeldocJob.stage === 'downloading'
                            ? '22%'
                            : babeldocJob.stage === 'importing'
                              ? '92%'
                              : '48%'
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Global Floating Translucent Toast Capsule (Apple Liquid Glass) */}
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed bottom-5 left-1/2 z-[70] -translate-x-1/2"
          >
            <div className="apple-glass pointer-events-auto flex items-center gap-2.5 rounded-full px-4 py-2 text-[13px] font-medium text-apple-primary">
              {toast.type === 'error' ? (
                <AlertCircle className="h-4 w-4 shrink-0 text-apple-danger" />
              ) : toast.type === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-apple-success" />
              ) : (
                <Info className="h-4 w-4 shrink-0 text-apple-accent-text" />
              )}
              <span className="max-w-md truncate">{toast.text}</span>
              <button
                type="button"
                onClick={clearToast}
                aria-label="关闭提示"
                className="apple-btn-ghost -mr-1 flex h-6 w-6 items-center justify-center rounded-full"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>
    </AppErrorBoundary>
  )
}

export default App
