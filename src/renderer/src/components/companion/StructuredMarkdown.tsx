import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import rehypeHighlight from 'rehype-highlight'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Maximize2,
  MessageSquarePlus,
  Play,
  Send,
  Sparkles,
  X,
  XCircle
} from 'lucide-react'
import type { PythonRunResult, PythonVerifyProgressEvent } from '@shared/types'
import { normalizeMathDelimiters, splitStructuredMarkdown } from '@shared/markdown-utils'
import {
  computeSelectionPopoverPosition,
  type SimpleRect
} from '@shared/selection-popover'

function findEnclosingScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null
  while (node) {
    const style = window.getComputedStyle(node)
    if (/(auto|scroll)/.test(style.overflowY)) {
      return node
    }
    node = node.parentElement
  }
  return null
}

function getEffectiveViewportRect(scrollEl: HTMLElement | null): SimpleRect {
  if (!scrollEl) {
    return {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight
    }
  }
  const rect = scrollEl.getBoundingClientRect()
  let effectiveBottom = rect.bottom
  const composerEl = scrollEl.parentElement?.querySelector('[data-chat-composer]') as HTMLElement | null
  if (composerEl) {
    const compRect = composerEl.getBoundingClientRect()
    if (compRect.top > rect.top + 48 && compRect.top < effectiveBottom) {
      effectiveBottom = compRect.top
    }
  }
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: effectiveBottom,
    width: rect.width,
    height: Math.max(0, effectiveBottom - rect.top)
  }
}

interface StructuredMarkdownProps {
  content: string
  structured?: boolean
  streaming?: boolean
  showFollowUps?: boolean
  messageId?: string
  threadId?: string
  pythonVerifyStatus?: PythonVerifyProgressEvent | null
  onClickFollowUp?: (question: string) => void
  onQuoteExcerpt?: (excerpt: string) => void
  onSendPythonResult?: (code: string, result: PythonRunResult) => void
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children)
  }
  return ''
}

interface HastNodeLike {
  type?: string
  value?: string
  children?: HastNodeLike[]
}

/**
 * Strip temporary `\u200B` flanking hints after remark-parse builds `<strong>` nodes,
 * ensuring zero invisible characters leak into the rendered DOM or clipboard.
 */
function rehypeStripZwsp() {
  return (tree: HastNodeLike) => {
    const visit = (node: HastNodeLike) => {
      if (node.type === 'text' && typeof node.value === 'string' && node.value.includes('\u200B')) {
        node.value = node.value.replace(/\u200B/g, '')
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child)
      }
    }
    visit(tree)
  }
}

const REHYPE_KATEX_OPTIONS = {
  strict: 'ignore' as const,
  errorColor: 'var(--label-secondary)'
}

const REMARK_PLUGINS = [remarkGfm, remarkMath]
const REHYPE_PLUGINS = [
  [rehypeKatex, REHYPE_KATEX_OPTIONS] as [typeof rehypeKatex, typeof REHYPE_KATEX_OPTIONS],
  rehypeHighlight,
  rehypeStripZwsp
]
const INLINE_REMARK_PLUGINS = [remarkMath]
const INLINE_REHYPE_PLUGINS = [
  [rehypeKatex, REHYPE_KATEX_OPTIONS] as [typeof rehypeKatex, typeof REHYPE_KATEX_OPTIONS],
  rehypeStripZwsp
]

const INLINE_MATH_OR_MD_HINT = /\$|\\\(|\\\[|\*\*|`/

/**
 * Lightweight inline Markdown + LaTeX renderer for section headings, follow-up chips,
 * and outline entries so inline formulas like `$D_r$` or `\(SO(3)\)` render cleanly.
 */
export const InlineMarkdown: React.FC<{ text: string }> = React.memo(({ text }) => {
  const needsRichRender = INLINE_MATH_OR_MD_HINT.test(text)
  const normalized = useMemo(
    () => (needsRichRender ? normalizeMathDelimiters(text, { fixCjkBoldFlanking: true }) : text),
    [needsRichRender, text]
  )
  if (!needsRichRender) {
    return <>{text}</>
  }
  return (
    <ReactMarkdown
      remarkPlugins={INLINE_REMARK_PLUGINS}
      rehypePlugins={INLINE_REHYPE_PLUGINS}
      components={{
        p: ({ children }) => <>{children}</>
      }}
    >
      {normalized}
    </ReactMarkdown>
  )
})
InlineMarkdown.displayName = 'InlineMarkdown'

// Pure in-memory session flag: resets to false on app restart
let skipPythonConfirmInSession = false

interface MarkdownCodeContextValue {
  streaming?: boolean
  messageId?: string
  threadId?: string
  pythonVerifyStatus?: PythonVerifyProgressEvent | null
  onSendPythonResult?: (code: string, result: PythonRunResult) => void
}

const MarkdownCodeContext = createContext<MarkdownCodeContextValue>({})

const CodePreBlock: React.FC<{
  children?: React.ReactNode
  streaming?: boolean
  messageId?: string
  threadId?: string
  pythonVerifyStatus?: PythonVerifyProgressEvent | null
  onSendPythonResult?: (code: string, result: PythonRunResult) => void
}> = ({ children, streaming, messageId, threadId, pythonVerifyStatus, onSendPythonResult }) => {
  const [copied, setCopied] = useState(false)
  const [running, setRunning] = useState(false)
  const [confirmRunOpen, setConfirmRunOpen] = useState(false)
  const [skipConfirmDraft, setSkipConfirmDraft] = useState(false)
  const [runResult, setRunResult] = useState<PythonRunResult | null>(null)
  const [repairedRounds, setRepairedRounds] = useState(0)
  const [zoomedImage, setZoomedImage] = useState<string | null>(null)

  useEffect(() => {
    if (!confirmRunOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setConfirmRunOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [confirmRunOpen])

  useEffect(() => {
    if (!zoomedImage) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setZoomedImage(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoomedImage])

  const codeEl = React.isValidElement<{ className?: string; children?: React.ReactNode }>(children)
    ? children
    : null
  const className = codeEl?.props.className ?? ''
  const langMatch = className.match(/language-([a-z0-9_+-]+)/i)
  const lang = (langMatch?.[1] ?? '').toLowerCase()
  const rawCode = useMemo(() => extractNodeText(codeEl ? codeEl.props.children : children), [codeEl, children])
  const isPython = lang === 'python' || lang === 'py' || (!lang && /\b(import torch|import numpy|def |print\()/.test(rawCode))

  if (lang === 'math-streaming') {
    return (
      <div className="paperlens-math-streaming my-2.5 overflow-x-auto rounded-xl border border-apple-separator bg-apple-fill-tertiary/45 px-3.5 py-2.5">
        <div className="mb-1 flex items-center gap-1.5 text-[10.5px] font-medium text-apple-label-tertiary">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-apple-accent" />
          公式输出中...
        </div>
        <div className="whitespace-pre-wrap break-all font-mono text-[12px] leading-relaxed text-apple-label-secondary">
          {rawCode.trim()}
        </div>
      </div>
    )
  }

  const handleCopy = () => {
    void navigator.clipboard.writeText(rawCode)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const executeRunPython = async () => {
    if (running || !rawCode.trim()) return
    setConfirmRunOpen(false)
    setRunning(true)
    setRunResult(null)
    setRepairedRounds(0)
    try {
      if (typeof window.api.python.verifyAndHeal === 'function') {
        const res = await window.api.python.verifyAndHeal({
          code: rawCode,
          messageId: messageId ?? null,
          threadId: threadId ?? null,
          maxRepairRounds: 3
        })
        setRepairedRounds(res.repaired ? res.repairRounds : 0)
        setRunResult(res.runResult)
      } else {
        const res = await window.api.python.run(rawCode)
        setRunResult(res)
      }
    } catch (err) {
      setRunResult({
        ok: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: -1,
        durationMs: 0
      })
    } finally {
      setRunning(false)
    }
  }

  const effectiveVerifyStatus = isPython && !streaming ? pythonVerifyStatus : null
  const isAutoVerifying =
    effectiveVerifyStatus?.phase === 'compiling' ||
    effectiveVerifyStatus?.phase === 'running' ||
    effectiveVerifyStatus?.phase === 'repairing'
  const displayedResult = runResult ?? effectiveVerifyStatus?.runResult ?? null
  const displayedRepairedRounds =
    repairedRounds || (effectiveVerifyStatus?.repaired ? effectiveVerifyStatus.round : 0)
  const busyRunning = running || isAutoVerifying
  const busyButtonLabel =
    effectiveVerifyStatus?.phase === 'repairing'
      ? `自动修复中 (${effectiveVerifyStatus.round}/${effectiveVerifyStatus.maxRounds})...`
      : effectiveVerifyStatus?.phase === 'compiling'
        ? '编译校验中...'
        : '验算中...'

  const handleRequestRunPython = () => {
    if (busyRunning || !rawCode.trim()) return
    if (skipPythonConfirmInSession) {
      void executeRunPython()
      return
    }
    setSkipConfirmDraft(false)
    setConfirmRunOpen(true)
  }

  return (
    <div className="my-3 overflow-hidden rounded-2xl border border-apple-separator bg-apple-content">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-apple-separator bg-apple-fill-tertiary/55 px-3.5 py-1.5 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-mono font-medium uppercase text-apple-label-secondary">
            {lang || (isPython ? 'python' : 'code')}
          </span>
          {effectiveVerifyStatus?.phase === 'verified' && (
            <span className="inline-flex items-center gap-1 rounded-full bg-apple-success-soft px-2 py-0.5 text-[10.5px] font-medium text-apple-success">
              <CheckCircle2 className="h-3 w-3" />
              {displayedRepairedRounds > 0
                ? `已自动修复 ${displayedRepairedRounds} 轮并通过编译验算`
                : '已通过本机编译验算'}
            </span>
          )}
          {isAutoVerifying && effectiveVerifyStatus?.detail && (
            <span className="inline-flex items-center gap-1 rounded-full bg-apple-accent-soft px-2 py-0.5 text-[10.5px] font-medium text-apple-accent-text">
              <Loader2 className="h-3 w-3 animate-spin" />
              {effectiveVerifyStatus.detail}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {isPython && !streaming && (
            <button
              type="button"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={handleRequestRunPython}
              disabled={busyRunning}
              className="flex h-6 items-center gap-1 rounded-full bg-apple-success-fill px-2.5 text-[11px] font-medium text-white shadow-sm transition hover:opacity-90 disabled:opacity-50"
              title="使用本机配置好的 Python (PyTorch) 环境编译并运行此代码块（报错将自动修复重试）"
            >
              {busyRunning ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Play className="h-3 w-3 fill-current" />
              )}
              {busyRunning ? busyButtonLabel : '本地 PyTorch 验算'}
            </button>
          )}
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={handleCopy}
            className="apple-btn-secondary flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium"
          >
            {copied ? (
              <Check className="h-3 w-3 text-apple-success" />
            ) : (
              <Copy className="h-3 w-3 text-apple-label-secondary" />
            )}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </div>

      <pre className="!my-0 !rounded-none !border-0 !bg-apple-content !p-3 overflow-x-auto text-[12px]">
        {children}
      </pre>

      {confirmRunOpen &&
        createPortal(
          <div
            onClick={(e) => {
              e.stopPropagation()
              setConfirmRunOpen(false)
            }}
            className="apple-backdrop fixed inset-0 z-[70] flex items-center justify-center p-4 pt-12"
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="确认本机运行 Python 代码"
              onClick={(e) => e.stopPropagation()}
              className="apple-sheet flex max-h-[80vh] w-full max-w-[540px] flex-col overflow-hidden rounded-[22px] p-5 text-apple-primary"
            >
              <h3 className="text-[15px] font-semibold tracking-[-0.015em]">
                确认在本机 Python 环境中运行代码？
              </h3>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-apple-label-secondary">
                代码将在独立临时目录与最小环境变量下运行（已隔离宿主敏感环境变量、默认 60 秒超时），但仍以当前系统用户权限执行。请先检查下方代码确认安全后再运行：
              </p>
              <pre className="mt-3 max-h-60 overflow-auto rounded-xl border border-apple-separator bg-apple-window p-3 font-mono text-[11.5px] leading-relaxed text-apple-primary">
                {rawCode.trim()}
              </pre>
              <label className="mt-3 inline-flex cursor-pointer items-center gap-2 self-start text-[12px] text-apple-label-secondary select-none">
                <input
                  type="checkbox"
                  checked={skipConfirmDraft}
                  onChange={(e) => setSkipConfirmDraft(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-apple-separator-strong accent-apple-accent"
                />
                <span>本次应用会话内不再提示（重启后恢复确认）</span>
              </label>
              <div className="mt-3.5 flex items-center justify-end gap-2">
                <button
                  type="button"
                  autoFocus
                  onClick={() => setConfirmRunOpen(false)}
                  className="apple-btn-secondary h-8 rounded-full px-4 text-[12.5px] font-medium"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (skipConfirmDraft) {
                      skipPythonConfirmInSession = true
                    }
                    void executeRunPython()
                  }}
                  className="flex h-8 items-center gap-1.5 rounded-full bg-apple-success-fill px-4 text-[12.5px] font-medium text-white shadow-sm transition hover:opacity-90"
                >
                  <Play className="h-3 w-3 fill-current" />
                  确认运行
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {displayedResult && (
        <div
          className={`border-t border-apple-separator px-3 py-2.5 text-[12px] ${
            displayedResult.ok ? 'bg-apple-success-soft text-apple-primary' : 'bg-apple-danger-soft text-apple-primary'
          }`}
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium">
              {displayedResult.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-apple-success" />
              ) : (
                <XCircle className="h-3.5 w-3.5 text-apple-danger" />
              )}
              <span className="tabular-nums">
                {displayedResult.ok
                  ? displayedRepairedRounds > 0
                    ? `自动修复 ${displayedRepairedRounds} 轮后验算通过 (${displayedResult.durationMs}ms)`
                    : `验算通过 (${displayedResult.durationMs}ms)`
                  : `运行出错 (exit ${displayedResult.exitCode ?? '?'})`}
              </span>
            </div>

            {onSendPythonResult && (
              <button
                type="button"
                onClick={() => onSendPythonResult(rawCode, displayedResult)}
                className="apple-btn-secondary flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-apple-accent-text"
              >
                <Send className="h-3 w-3" />
                {displayedResult.ok ? '把验算结果发给 AI 分析' : '把报错发给 AI 修正'}
              </button>
            )}
          </div>

          {displayedResult.stdout && (
            <pre className="!my-1 max-h-48 overflow-auto rounded-lg border border-apple-separator bg-apple-content p-2 font-mono text-[11px] leading-relaxed text-apple-primary">
              {displayedResult.stdout}
            </pre>
          )}
          {displayedResult.stderr && (
            <pre className="!my-1 max-h-48 overflow-auto rounded-lg border border-apple-danger/30 bg-apple-content p-2 font-mono text-[11px] leading-relaxed text-apple-danger">
              {displayedResult.stderr}
            </pre>
          )}
          {displayedResult.images && displayedResult.images.length > 0 && (
            <div className="my-2 space-y-2">
              <div
                className={`grid gap-2 ${
                  displayedResult.images.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
                }`}
              >
                {displayedResult.images.map((src, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setZoomedImage(src)}
                    title="点击放大查看图表"
                    className="group relative block w-full overflow-hidden rounded-lg border border-apple-separator bg-white p-1.5 text-left transition hover:border-apple-accent/60"
                  >
                    <img
                      src={src}
                      alt={`验算可视化图表 ${idx + 1}`}
                      className="max-h-72 w-full object-contain"
                    />
                    <span className="pointer-events-none absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition group-hover:opacity-100">
                      <Maximize2 className="h-3 w-3" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {!displayedResult.stdout &&
            !displayedResult.stderr &&
            (!displayedResult.images || displayedResult.images.length === 0) && (
            <div className="text-[11px] text-apple-label-secondary">
              （脚本正常结束，无控制台打印输出）
            </div>
          )}
        </div>
      )}

      {zoomedImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="验算图表大图预览"
          onClick={() => setZoomedImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-[90vw] overflow-hidden rounded-2xl border border-apple-separator-strong bg-white p-3 shadow-apple-lg"
          >
            <button
              type="button"
              onClick={() => setZoomedImage(null)}
              aria-label="关闭预览"
              className="absolute right-3 top-3 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-white transition hover:bg-black/80"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={zoomedImage}
              alt="验算可视化图表大图"
              className="max-h-[82vh] max-w-[84vw] object-contain"
            />
          </div>
        </div>
      )}
    </div>
  )
}

const MarkdownPreBlock: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { streaming, messageId, threadId, pythonVerifyStatus, onSendPythonResult } =
    useContext(MarkdownCodeContext)
  return (
    <CodePreBlock
      streaming={streaming}
      messageId={messageId}
      threadId={threadId}
      pythonVerifyStatus={pythonVerifyStatus}
      onSendPythonResult={onSendPythonResult}
    >
      {children}
    </CodePreBlock>
  )
}

const MarkdownTableWrapper: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <div className="my-2 overflow-x-auto">
    <table>{children}</table>
  </div>
)

// Module-level constant keeps component identity stable across re-renders so CodePreBlock never unmounts
const MARKDOWN_COMPONENTS = {
  pre: MarkdownPreBlock,
  table: MarkdownTableWrapper
}

const MarkdownBody: React.FC<{
  text: string
  streaming?: boolean
  messageId?: string
  threadId?: string
  pythonVerifyStatus?: PythonVerifyProgressEvent | null
  onSendPythonResult?: (code: string, result: PythonRunResult) => void
}> = React.memo(({ text, streaming, messageId, threadId, pythonVerifyStatus, onSendPythonResult }) => {
  const normalized = useMemo(
    () => normalizeMathDelimiters(text, { streaming, fixCjkBoldFlanking: true }),
    [text, streaming]
  )
  const codeCtxValue = useMemo(
    () => ({ streaming, messageId, threadId, pythonVerifyStatus, onSendPythonResult }),
    [streaming, messageId, threadId, pythonVerifyStatus, onSendPythonResult]
  )
  return (
    <div className="paperlens-md">
      <MarkdownCodeContext.Provider value={codeCtxValue}>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          rehypePlugins={REHYPE_PLUGINS}
          components={MARKDOWN_COMPONENTS}
        >
          {normalized}
        </ReactMarkdown>
      </MarkdownCodeContext.Provider>
    </div>
  )
})
MarkdownBody.displayName = 'MarkdownBody'

export const StructuredMarkdown: React.FC<StructuredMarkdownProps> = ({
  content,
  structured = true,
  streaming = false,
  showFollowUps = true,
  messageId,
  threadId,
  pythonVerifyStatus,
  onClickFollowUp,
  onQuoteExcerpt,
  onSendPythonResult
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const quoteBtnRef = useRef<HTMLButtonElement | null>(null)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [quoteBtn, setQuoteBtn] = useState<{ text: string; x: number; y: number } | null>(null)

  const dismissQuoteAndClearSelection = () => {
    setQuoteBtn(null)
    window.getSelection()?.removeAllRanges()
  }

  useEffect(() => {
    if (!quoteBtn) return
    const container = containerRef.current
    const scrollEl = findEnclosingScrollContainer(container)

    const syncPositionWithScroll = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !container || !container.contains(sel.anchorNode)) {
        setQuoteBtn(null)
        return
      }
      const range = sel.getRangeAt(0)
      const selRect = range.getBoundingClientRect()
      const viewportRect = getEffectiveViewportRect(scrollEl)
      const btnWidth = quoteBtnRef.current?.offsetWidth || 104
      const btnHeight = quoteBtnRef.current?.offsetHeight || 32
      const pos = computeSelectionPopoverPosition({
        selectionRect: selRect,
        viewportRect,
        buttonWidth: btnWidth,
        buttonHeight: btnHeight
      })
      if (!pos.visible) {
        // Selected text left the visible chat display window -> deselect and hide button
        dismissQuoteAndClearSelection()
        return
      }
      // Update DOM style directly for 0-lag 60fps tracking during scroll
      if (quoteBtnRef.current) {
        quoteBtnRef.current.style.left = `${pos.x}px`
        quoteBtnRef.current.style.top = `${pos.y}px`
      }
    }

    const onGlobalMouseDown = (e: MouseEvent) => {
      if (quoteBtnRef.current?.contains(e.target as Node)) return
      dismissQuoteAndClearSelection()
    }

    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !container || !container.contains(sel.anchorNode)) {
        setQuoteBtn(null)
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dismissQuoteAndClearSelection()
      }
    }

    scrollEl?.addEventListener('scroll', syncPositionWithScroll, { passive: true })
    window.addEventListener('resize', syncPositionWithScroll, { passive: true })
    window.addEventListener('mousedown', onGlobalMouseDown)
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      scrollEl?.removeEventListener('scroll', syncPositionWithScroll)
      window.removeEventListener('resize', syncPositionWithScroll)
      window.removeEventListener('mousedown', onGlobalMouseDown)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [quoteBtn])

  const parsed = useMemo(() => splitStructuredMarkdown(content), [content])

  const handleMouseUp = () => {
    if (!onQuoteExcerpt) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setQuoteBtn(null)
      return
    }
    const text = sel.toString().replace(/\u200B/g, '').replace(/\s+/g, ' ').trim()
    if (text.length < 3 || text.length > 500) {
      setQuoteBtn(null)
      return
    }
    const container = containerRef.current
    if (!container || !container.contains(sel.anchorNode)) {
      setQuoteBtn(null)
      return
    }
    const range = sel.getRangeAt(0)
    const selRect = range.getBoundingClientRect()
    const scrollEl = findEnclosingScrollContainer(container)
    const viewportRect = getEffectiveViewportRect(scrollEl)
    const pos = computeSelectionPopoverPosition({
      selectionRect: selRect,
      viewportRect
    })
    if (!pos.visible) {
      dismissQuoteAndClearSelection()
      return
    }
    setQuoteBtn({ text, x: pos.x, y: pos.y })
  }

  const toggleSection = (title: string) => {
    setCollapsed((prev) => ({ ...prev, [title]: !prev[title] }))
  }

  return (
    <div
      ref={containerRef}
      onMouseUp={handleMouseUp}
      onMouseDown={() => {
        if (quoteBtn) setQuoteBtn(null)
      }}
      className="relative"
    >
      {structured && parsed.sections.length >= 2 ? (
        <div className="space-y-3">
          {parsed.intro && (
            <MarkdownBody
              text={parsed.intro}
              streaming={streaming}
              messageId={messageId}
              threadId={threadId}
              pythonVerifyStatus={pythonVerifyStatus}
              onSendPythonResult={onSendPythonResult}
            />
          )}
          <div className="divide-y divide-apple-separator overflow-hidden rounded-2xl border border-apple-separator bg-apple-content">
            {parsed.sections.map((sec) => {
              const isCollapsed = Boolean(collapsed[sec.title])
              return (
                <div key={sec.title}>
                  <button
                    type="button"
                    onClick={() => toggleSection(sec.title)}
                    className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-[13px] font-semibold text-apple-primary transition hover:bg-apple-hover"
                  >
                    <span className="min-w-0 flex-1 pr-2">
                      <InlineMarkdown text={sec.title} />
                    </span>
                    {isCollapsed ? (
                      <ChevronRight className="h-4 w-4 text-apple-label-tertiary" />
                    ) : (
                      <ChevronDown className="h-4 w-4 text-apple-label-tertiary" />
                    )}
                  </button>
                  {!isCollapsed && (
                    <div className="px-3.5 pb-3 pt-0.5">
                      <MarkdownBody
                        text={sec.body}
                        streaming={streaming}
                        messageId={messageId}
                        threadId={threadId}
                        pythonVerifyStatus={pythonVerifyStatus}
                        onSendPythonResult={onSendPythonResult}
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <MarkdownBody
          text={parsed.body}
          streaming={streaming}
          messageId={messageId}
          threadId={threadId}
          pythonVerifyStatus={pythonVerifyStatus}
          onSendPythonResult={onSendPythonResult}
        />
      )}

      {/* Clickable Suggested Follow-up Chips (silent async fade-in) */}
      {!streaming && showFollowUps && parsed.followUps.length > 0 && onClickFollowUp && (
        <div className="mt-4 rounded-2xl border border-apple-separator bg-apple-window/65 p-3 transition-opacity duration-300">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-apple-label-secondary">
            <Sparkles className="h-3.5 w-3.5 text-apple-label-tertiary" />
            推荐继续追问
          </div>
          <div className="flex flex-col gap-1">
            {parsed.followUps.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => onClickFollowUp(q)}
                className="apple-source-row rounded-xl px-3 py-1.5 text-left text-[12px]"
              >
                <InlineMarkdown text={q} />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Liquid Glass Floating Quote-to-Branch button when selecting text inside AI answer */}
      {quoteBtn && onQuoteExcerpt && (
        <button
          ref={quoteBtnRef}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onQuoteExcerpt(quoteBtn.text)
            setQuoteBtn(null)
            window.getSelection()?.removeAllRanges()
          }}
          style={{ left: quoteBtn.x, top: quoteBtn.y }}
          className="apple-glass-pill fixed z-50 flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-medium text-apple-primary transition hover:bg-apple-accent hover:text-white"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          追问此句
        </button>
      )}
    </div>
  )
}
