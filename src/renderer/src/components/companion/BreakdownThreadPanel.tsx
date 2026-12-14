import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CornerDownLeft,
  Cpu,
  Crosshair,
  Link2,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  PictureInPicture2,
  Play,
  RefreshCw,
  Send,
  Settings,
  Sparkles,
  Square,
  X
} from 'lucide-react'
import {
  CONTENT_KIND_META,
  DEFAULT_FOLLOWUP_RETENTION_COUNT,
  DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED,
  DEPTH_MODE_META,
  type BreakdownDepth,
  type BreakdownThread,
  type ChatOutlineEntry,
  type ContentKind,
  type PythonRunResult
} from '@shared/types'
import { formatShortcutDisplay, isImeComposing, matchesShortcut } from '@shared/shortcuts'
import { useAppStore } from '../../store/useAppStore'
import { InlineMarkdown, StructuredMarkdown } from './StructuredMarkdown'

const QUICK_FOLLOWUPS = [
  { label: '举个具体数值例子', prompt: '请用极简的小维度（例如 B=1, T=3, d=4）举一个具体数值前向计算例子，一步步算给我看。' },
  { label: '展开中间推导', prompt: '请把这里省略的数学推导中间步骤完整展开，每一步注明依据。' },
  {
    label: 'PyTorch 复现例程',
    prompt:
      '请给出单个可直接独立运行的纯 PyTorch 复现例程（顶部注释标出预计运行时间与 PyCharm 长时间训练调参点；优先以清晰 Demo 写透核心模块、mask/多头/数值稳定分支与关键对照实验，无法简化时采用 Config + nn.Module + 损失/优化器小步闭环；仅在核心公式、张量维度变化与数值稳定处写精炼中文注释；只用纯 torch 与标准库保证零报错；控制台清爽打印直觉数值对比表与一句话结论，不写冗余 assert；仅适合画图时按需用 try/except ImportError 附 matplotlib 图表）。'
  },
  { label: '去掉它会怎样', prompt: '如果消融/去掉这一项设计，或者换成最朴素的替代方案，模型行为和性能会怎样变化？' }
]

const DEPTH_DRAFT_PROMPTS: Record<BreakdownDepth, string> = {
  intuitive: '请从【直觉入门】视角，用最简洁的通俗类比与具体小例子讲清这里的核心思想与动机：',
  technical: '请从【技术精讲】视角，按第一性原理拆解这里的符号维度、关键推导跳步与设计动机：',
  implementation:
    '请从【实现复现】视角，给出单个可直接独立运行的纯 PyTorch 例程（顶部注释标出预计运行时间与 PyCharm 长训练调参点；优先写透核心模块、边界分支与对照实验，必要时用完整模块化训练闭环；关键公式/张量维度/数值稳定处写精炼中文注释；清爽直觉对比输出，不写冗余 assert；仅适合画图时按需 matplotlib 降级可视化）及关键工程注意点：',
  critical: '请从【审稿批判】视角，精炼指出这里的隐含假设、边界局限或消融盲区：',
  associate:
    '请从【技术联想】视角，围绕此处选中内容精炼补充：1）前作来源与后续演进技术路线（按时间/思路脉络点明每步解决的痛点）；2）同一问题的平行替代路线及核心取舍对比；3）2–3 篇最值得顺藤摸瓜的代表论文（给出标题与一句话核心摘要，仅列确信真实存在的论文，切勿编造）。'
}

const DEPTH_KEYS: BreakdownDepth[] = [
  'intuitive',
  'technical',
  'implementation',
  'critical',
  'associate'
]
const KIND_KEYS: ContentKind[] = ['formula', 'figure', 'algorithm', 'table', 'concept', 'general']

interface BreakdownThreadPanelProps {
  thread: BreakdownThread | null
  onCollapse?: () => void
  collapseTitle?: string
}

export const BreakdownThreadPanel: React.FC<BreakdownThreadPanelProps> = ({
  thread,
  onCollapse,
  collapseTitle
}) => {
  const {
    activePaperId,
    appSettings,
    modelProfiles,
    extensions,
    focusFollowUpNonce,
    messagesByThread,
    streamsByThread,
    queuedFollowUpsByThread,
    queuePausedByThread,
    createFullPaperChat,
    updateThreadMeta,
    retryBreakdown,
    sendFollowUp,
    removeQueuedFollowUp,
    clearQueuedFollowUps,
    resumeQueuedFollowUps,
    abortThreadStream,
    deleteAttachmentFromThread,
    requestJumpToPage,
    addFloatingSnip,
    setSettingsOpen
  } = useAppStore()

  const chatOutlineEnabled = Boolean(
    extensions.find((e) => e.id === 'chat-outline')?.enabled ??
      appSettings.enabledExtensions['chat-outline']
  )

  const [question, setQuestion] = useState('')
  const [quotedExcerpt, setQuotedExcerpt] = useState<string | null>(null)
  const [lightboxImage, setLightboxImage] = useState<string | null>(null)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [outlineEntries, setOutlineEntries] = useState<ChatOutlineEntry[]>([])
  const [outlineLoading, setOutlineLoading] = useState(false)
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [headerCollapsed, setHeaderCollapsed] = useState(false)
  const [kindMenuOpen, setKindMenuOpen] = useState(false)

  const scrollBoxRef = useRef<HTMLDivElement | null>(null)
  const scrollEndRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const kindMenuRef = useRef<HTMLDivElement | null>(null)
  const messageRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  const messages = thread ? (messagesByThread[thread.id] ?? []) : []
  const streamState = thread ? streamsByThread[thread.id] : undefined
  const isStreaming = Boolean(streamState && !streamState.error)
  const queuedItems = thread ? (queuedFollowUpsByThread[thread.id] ?? []) : []
  const isQueuePaused = thread ? Boolean(queuePausedByThread[thread.id]) : false
  const completedSignature = messages.map((m) => `${m.id}:${m.role}`).join('|')

  const updateScrollIndicator = () => {
    const el = scrollBoxRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setShowScrollBottom(distanceFromBottom > 36)
  }

  const scrollToBottom = () => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  useEffect(() => {
    setQuotedExcerpt(null)
    setQuestion('')
    setLightboxImage(null)
    setOutlineOpen(false)
    setKindMenuOpen(false)
    setOutlineEntries([])
    setHighlightedMessageId(null)
    setShowScrollBottom(false)
    if (scrollBoxRef.current) {
      scrollBoxRef.current.scrollTop = 0
    }
  }, [thread?.id])

  useEffect(() => {
    if (!kindMenuOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (kindMenuRef.current?.contains(e.target as Node)) return
      setKindMenuOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setKindMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [kindMenuOpen])

  // Real-time scan of completed messages via chat-outline plugin
  useEffect(() => {
    if (!thread || !chatOutlineEnabled) {
      setOutlineOpen(false)
      setOutlineEntries([])
      setOutlineLoading(false)
      return
    }
    if (!window.api.extensions?.buildChatOutline) return
    if (messages.length === 0) {
      setOutlineEntries([])
      setOutlineLoading(false)
      return
    }

    let cancelled = false
    setOutlineLoading(true)
    void window.api.extensions
      .buildChatOutline({
        threadId: thread.id,
        threadTitle: thread.title,
        contentKind: thread.contentKind,
        selectedText: thread.selectedText
      })
      .then((entries) => {
        if (!cancelled) {
          setOutlineEntries(entries)
          setOutlineLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOutlineLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [thread?.id, chatOutlineEnabled, completedSignature])

  useEffect(() => {
    if (!outlineOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOutlineOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [outlineOpen])

  const handleJumpToOutlineEntry = (entry: ChatOutlineEntry) => {
    setOutlineOpen(false)
    const target = messageRefs.current.get(entry.messageId)
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setHighlightedMessageId(entry.messageId)
      setTimeout(() => {
        setHighlightedMessageId((cur) => (cur === entry.messageId ? null : cur))
      }, 1200)
    }
  }

  // Focus composer when Ctrl+L (or custom focusFollowUp shortcut) triggers
  const lastHandledFocusNonceRef = useRef(0)
  useEffect(() => {
    if (focusFollowUpNonce <= 0 || focusFollowUpNonce === lastHandledFocusNonceRef.current) return
    lastHandledFocusNonceRef.current = focusFollowUpNonce
    // Ignore stale nonces from an earlier paper/view when remounting
    if (Date.now() - focusFollowUpNonce > 800) return
    if (!thread && activePaperId) {
      void createFullPaperChat(activePaperId)
      setTimeout(() => inputRef.current?.focus(), 60)
      return
    }
    setTimeout(() => inputRef.current?.focus(), 30)
  }, [focusFollowUpNonce, thread, activePaperId, createFullPaperChat])

  useEffect(() => {
    if (!lightboxImage) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setLightboxImage(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [lightboxImage])

  // Do NOT auto-scroll while tokens stream; only refresh the "scroll to bottom" button visibility
  useEffect(() => {
    updateScrollIndicator()
  }, [messages.length, streamState?.content])

  const threadIdRef = useRef<string | null>(thread?.id ?? null)
  threadIdRef.current = thread?.id ?? null

  const handleQuoteFromAi = useCallback((excerpt: string) => {
    setQuotedExcerpt(excerpt)
    setTimeout(() => inputRef.current?.focus(), 30)
  }, [])

  const handleSendPythonResult = useCallback(
    (code: string, result: PythonRunResult) => {
      const currentThreadId = threadIdRef.current
      if (!currentThreadId) return
      const prompt = result.ok
        ? `我在本地 PyTorch 环境运行了上面这段验算代码，输出如下：\n\`\`\`text\n${result.stdout || '(无输出)'}\n\`\`\`\n请结合实际张量形状和输出数值，帮我进一步解读关键维度或核对是否与论文公式完全一致。`
        : `我在本地 PyTorch 环境运行下面这段代码时报错了：\n\`\`\`python\n${code.slice(0, 1400)}\n\`\`\`\n报错信息：\n\`\`\`text\n${result.stderr.slice(0, 1200)}\n\`\`\`\n请指出问题原因，并给出修正后可直接运行的完整 PyTorch 代码。`
      void sendFollowUp(currentThreadId, prompt)
    },
    [sendFollowUp]
  )

  const collapseHeaderButton = onCollapse ? (
    <button
      type="button"
      onClick={onCollapse}
      aria-label="隐藏右侧拆解栏"
      title={collapseTitle ?? '隐藏右侧拆解栏'}
      className="apple-btn-ghost flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-apple-label-tertiary transition active:scale-[0.94] motion-reduce:transition-none"
    >
      <ChevronRight className="h-4 w-4" strokeWidth={1.8} />
    </button>
  ) : null

  if (!thread) {
    return (
      <div className="apple-pane flex h-full flex-col overflow-hidden rounded-2xl text-apple-primary">
        <div className="flex h-12 items-center justify-between border-b border-apple-separator px-3">
          <div>{collapseHeaderButton}</div>
          {activePaperId && (
            <button
              type="button"
              onClick={() => void createFullPaperChat(activePaperId)}
              className="apple-btn-secondary inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
            >
              <MessageSquarePlus className="h-3.5 w-3.5 text-apple-label-secondary" />
              新建聊天窗口
            </button>
          )}
        </div>
        <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-apple-fill-tertiary text-apple-label-secondary">
            <Sparkles className="h-6 w-6" />
          </div>
          <div className="mb-1 text-[11px] font-medium text-apple-label-tertiary">
            熊二大人教你读论文
          </div>
          <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-apple-primary">
            划选或框选，拜请熊二大人拆解
          </h3>
          <p className="mt-2 max-w-xs text-[13px] leading-relaxed text-apple-label-secondary">
            在左侧 PDF 中直接<span className="font-medium text-apple-primary">划选文字</span>，或按{' '}
            <kbd className="rounded-md border border-apple-separator-strong bg-apple-fill-tertiary px-1.5 py-0.5 font-mono text-[11px] text-apple-primary">
              {formatShortcutDisplay(appSettings.shortcuts.toggleSnip)}
            </kbd>{' '}
            键<span className="font-medium text-apple-primary">框选公式 / 架构图 / 表格</span>
            ，也可直接开启基于论文全文的自由对话。
          </p>
          {activePaperId && (
            <button
              type="button"
              onClick={() => void createFullPaperChat(activePaperId)}
              className="apple-btn-secondary mt-5 inline-flex h-9 items-center gap-2 rounded-full px-5 text-[13px] font-medium"
            >
              <MessageSquarePlus className="h-4 w-4 text-apple-label-secondary" />
              新建聊天窗口
            </button>
          )}
        </div>
      </div>
    )
  }

  const isFullPaperChat = thread.selectionType === 'chat'
  const defaultTextProfile =
    modelProfiles.find((p) => p.isDefaultText) ?? modelProfiles[0] ?? null
  const activeChatProfile =
    (thread.modelProfileId
      ? modelProfiles.find((p) => p.id === thread.modelProfileId)
      : null) ?? defaultTextProfile
  const showPreSendModelPicker = isFullPaperChat && messages.length === 0 && !isStreaming
  const attachments = thread.attachments ?? []
  // Unbound attachments (messageId == null) are queued for THIS next follow-up; bound ones render inline on their historical user turn
  const pendingAttachments = attachments.filter((a) => !a.messageId)
  const attachmentsByMessageId = new Map<string, typeof attachments>()
  for (const att of attachments) {
    if (!att.messageId || att.messageId === '__initial__') continue
    const list = attachmentsByMessageId.get(att.messageId) ?? []
    list.push(att)
    attachmentsByMessageId.set(att.messageId, list)
  }

  const outlineToggleButton = chatOutlineEnabled ? (
    <button
      type="button"
      onClick={() => setOutlineOpen((v) => !v)}
      title="对话目录索引"
      aria-label="对话目录索引"
      aria-expanded={outlineOpen}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition ${
        outlineOpen
          ? 'bg-apple-fill-tertiary text-apple-primary'
          : 'apple-btn-ghost'
      }`}
    >
      <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" aria-hidden="true">
        <circle cx="3.5" cy="5" r="1.25" fill="currentColor" />
        <line
          x1="7"
          y1="5"
          x2="17"
          y2="5"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="3.5" cy="10" r="1.25" fill="currentColor" />
        <line
          x1="7"
          y1="10"
          x2="17"
          y2="10"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="3.5" cy="15" r="1.25" fill="currentColor" />
        <line
          x1="7"
          y1="15"
          x2="17"
          y2="15"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    </button>
  ) : null

  const handleSubmitQuestion = async (customText?: string) => {
    const q = (customText ?? question).trim()
    if (!q) return
    if (!customText) setQuestion('')
    const excerptToSend = customText ? null : quotedExcerpt
    if (!customText) setQuotedExcerpt(null)
    await sendFollowUp(thread.id, q, excerptToSend)
  }

  const handleSelectDepthPrompt = (mode: BreakdownDepth) => {
    void updateThreadMeta(thread.id, { depthMode: mode })
    const draft = DEPTH_DRAFT_PROMPTS[mode]
    const currentTrimmed = question.trim()

    // Preserve user's custom typed text: only replace when empty or switching between template presets
    let nextText = draft
    if (currentTrimmed) {
      let strippedCustom = currentTrimmed
      for (const preset of Object.values(DEPTH_DRAFT_PROMPTS)) {
        if (currentTrimmed === preset) {
          strippedCustom = ''
          break
        }
        if (currentTrimmed.startsWith(preset)) {
          strippedCustom = currentTrimmed.slice(preset.length).trim()
          break
        }
      }
      if (strippedCustom) {
        nextText = `${draft}\n${strippedCustom}`
      }
    }

    setQuestion(nextText)
    setTimeout(() => {
      const el = inputRef.current
      if (el) {
        el.focus()
        el.setSelectionRange(nextText.length, nextText.length)
      }
    }, 20)
  }

  // Stable handlers handleQuoteFromAi / handleSendPythonResult are defined above via useCallback

  return (
    <div className="apple-pane flex h-full flex-col overflow-hidden rounded-2xl text-apple-primary">
      {/* Thread Top Header (collapsible from 视角模板 upwards to maximize chat area) */}
      {!headerCollapsed && (
      <div className="border-b border-apple-separator bg-apple-window/45 px-3.5 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {collapseHeaderButton}
            {isFullPaperChat ? (
              <>
                <span className="flex shrink-0 items-center gap-1 rounded-full bg-apple-fill-tertiary px-2.5 py-0.5 text-[12px] font-medium text-apple-label-secondary">
                  <MessageSquare className="h-3 w-3" />
                  全文对话
                </span>
                {!showPreSendModelPicker && activeChatProfile && (
                  <span
                    className="truncate text-[12px] text-apple-label-tertiary"
                    title={`本次对话模型：${activeChatProfile.name} (${activeChatProfile.modelId})`}
                  >
                    {activeChatProfile.name}
                  </span>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => requestJumpToPage(thread.pageNumber, thread.id)}
                  className="apple-btn-secondary flex h-6 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium tabular-nums"
                  title="点击定位到原文高亮位置"
                >
                  <Crosshair className="h-3 w-3 text-apple-label-secondary" />
                  第 {thread.pageNumber} 页
                </button>

                <div ref={kindMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setKindMenuOpen((v) => !v)}
                    aria-haspopup="listbox"
                    aria-expanded={kindMenuOpen}
                    className="flex h-6 items-center gap-1.5 rounded-full bg-apple-fill-tertiary px-2.5 text-[11px] font-medium text-apple-primary transition hover:bg-apple-hover"
                    title="修改对话类型"
                  >
                    <span
                      style={{
                        backgroundColor: (
                          CONTENT_KIND_META[thread.contentKind] ?? CONTENT_KIND_META.concept
                        ).color
                      }}
                      className="h-2 w-2 shrink-0 rounded-full"
                    />
                    <span>
                      {(CONTENT_KIND_META[thread.contentKind] ?? CONTENT_KIND_META.concept).label}
                    </span>
                    <ChevronDown className="h-3 w-3 text-apple-label-tertiary" />
                  </button>

                  {kindMenuOpen && (
                    <div
                      role="listbox"
                      className="absolute left-0 top-7 z-40 w-32 overflow-hidden rounded-2xl border border-apple-separator-strong bg-apple-elevated p-1 shadow-apple-lg"
                    >
                      {KIND_KEYS.map((k) => {
                        const meta = CONTENT_KIND_META[k]
                        const selected = thread.contentKind === k
                        return (
                          <button
                            key={k}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            onClick={() => {
                              setKindMenuOpen(false)
                              if (k !== thread.contentKind) {
                                void updateThreadMeta(thread.id, { contentKind: k })
                              }
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] ${
                              selected ? 'apple-source-row-active' : 'apple-source-row'
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <span
                                style={{ backgroundColor: meta.color }}
                                className="h-2 w-2 shrink-0 rounded-full"
                              />
                              <span>{meta.label}</span>
                            </span>
                            {selected && <Check className="h-3 w-3 shrink-0 text-apple-accent-text" />}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {activePaperId && (
              <button
                type="button"
                onClick={() => void createFullPaperChat(activePaperId)}
                className="apple-btn-secondary inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium"
              >
                <MessageSquarePlus className="h-3.5 w-3.5 text-apple-label-secondary" />
                新建聊天窗口
              </button>
            )}
            {isFullPaperChat && outlineToggleButton}
          </div>
        </div>

        {/* Selected Content Source Preview (hidden in full-paper pure chat) */}
        {!isFullPaperChat && (
        <div className="mt-2.5 rounded-xl border border-apple-separator bg-apple-content p-2.5">
          {thread.selectionType === 'region' && thread.imageDataUrl ? (
            <div className="group relative">
              <img
                src={thread.imageDataUrl}
                alt="框选区域截图"
                onClick={() => setLightboxImage(thread.imageDataUrl ?? null)}
                className="max-h-36 w-full cursor-zoom-in rounded-lg border border-apple-separator bg-white object-contain"
              />
              <div className="absolute right-2 top-2 flex items-center gap-1 opacity-0 transition group-hover:opacity-100">
                <button
                  type="button"
                  onClick={() => {
                    if (!thread.imageDataUrl) return
                    addFloatingSnip({
                      pageNumber: thread.pageNumber,
                      imageDataUrl: thread.imageDataUrl,
                      label: thread.title.slice(0, 24)
                    })
                  }}
                  aria-label="悬浮贴图到阅读区对照"
                  className="apple-glass flex h-7 w-7 items-center justify-center rounded-full text-apple-primary hover:text-apple-accent-text"
                  title="悬浮贴图到阅读区对照"
                >
                  <PictureInPicture2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxImage(thread.imageDataUrl ?? null)}
                  aria-label="查看大图"
                  className="apple-glass flex h-7 w-7 items-center justify-center rounded-full text-apple-primary hover:text-apple-accent-text"
                  title="查看大图"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </div>
              {thread.selectedText && (
                <p className="mt-1.5 line-clamp-2 text-[12px] text-apple-label-tertiary">
                  辅助提取文本：{thread.selectedText}
                </p>
              )}
            </div>
          ) : (
            <p className="line-clamp-3 border-l-2 border-apple-separator-strong pl-2.5 text-[12px] leading-relaxed text-apple-label-secondary">
              {thread.selectedText}
            </p>
          )}
        </div>
        )}

        {/* Cross-Page Attached References */}
        {attachments.length > 0 && (
          <div className="mt-2 rounded-xl border border-apple-separator bg-apple-fill-tertiary/55 p-2">
            <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-apple-label-secondary">
              <Link2 className="h-3 w-3" />
              已追加跨页引用 ({attachments.length}) · 追问时自动附带
            </div>
            <div className="flex flex-wrap gap-1.5">
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="flex items-center gap-1.5 rounded-full border border-apple-separator bg-apple-content px-2.5 py-0.5 text-[12px] text-apple-primary"
                >
                  {att.imageDataUrl && (
                    <img
                      src={att.imageDataUrl}
                      alt={att.label}
                      onClick={() => setLightboxImage(att.imageDataUrl ?? null)}
                      className="h-5 w-7 cursor-zoom-in rounded border border-apple-separator bg-white object-cover"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => requestJumpToPage(att.pageNumber)}
                    className="max-w-[160px] truncate text-left hover:text-apple-accent-text"
                    title={`点击跳转到第 ${att.pageNumber} 页：${att.selectedText || att.label}`}
                  >
                    <span className="font-mono font-semibold tabular-nums text-apple-label-secondary">
                      p.{att.pageNumber}
                    </span>{' '}
                    {att.selectedText ? att.selectedText.slice(0, 26) : '框选截图'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteAttachmentFromThread(thread.id, att.id)}
                    aria-label="移除该引用"
                    className="flex h-4 w-4 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-danger-soft hover:text-apple-danger"
                    title="移除该引用"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Depth / Lens Switcher (hidden in full-paper pure chat) */}
        {!isFullPaperChat && (
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[12px] font-medium text-apple-label-secondary">
                视角模板
              </span>
              <div className="apple-segmented flex flex-wrap items-center gap-0.5">
                {DEPTH_KEYS.map((mode) => {
                  const active = thread.depthMode === mode
                  return (
                    <button
                      type="button"
                      key={mode}
                      onClick={() => handleSelectDepthPrompt(mode)}
                      title={`${DEPTH_MODE_META[mode].description}（点击填充到下方输入框，由你编辑后发送）`}
                      className={`h-6 rounded-full px-2.5 text-[11px] font-medium transition ${
                        active
                          ? 'apple-segmented-active'
                          : 'text-apple-label-secondary hover:text-apple-primary'
                      }`}
                    >
                      {DEPTH_MODE_META[mode].shortLabel}
                    </button>
                  )
                })}
              </div>
            </div>

            {outlineToggleButton}
          </div>
        )}
      </div>
      )}

      {/* Editorial Message Thread + Floating Liquid Glass Composer Container */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-apple-content">
        {/* Tiny Centered Top-Edge Collapse/Restore Handle */}
        <button
          type="button"
          onClick={() =>
            setHeaderCollapsed((prev) => {
              const next = !prev
              if (next) {
                setKindMenuOpen(false)
              }
              return next
            })
          }
          title={headerCollapsed ? '展开顶部信息与视角模板' : '收起顶部信息，扩大对话窗口'}
          aria-label={headerCollapsed ? '展开顶部信息与视角模板' : '收起顶部信息，扩大对话窗口'}
          aria-expanded={!headerCollapsed}
          className="apple-edge-handle absolute left-1/2 top-0 z-20 flex h-4 w-12 -translate-x-1/2 items-center justify-center rounded-b-full border border-t-0 hover:h-5"
        >
          {headerCollapsed ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronUp className="h-3.5 w-3.5" />
          )}
        </button>

        {/* Keep Right Sidebar collapse trigger accessible at top-left when inner header is collapsed */}
        {headerCollapsed && onCollapse && (
          <div className="absolute left-3 top-2 z-20">
            <button
              type="button"
              onClick={onCollapse}
              aria-label="隐藏右侧拆解栏"
              title={collapseTitle ?? '隐藏右侧拆解栏'}
              className="apple-glass-pill flex h-7 w-7 items-center justify-center rounded-full text-apple-label-secondary transition hover:text-apple-primary active:scale-[0.94] motion-reduce:transition-none"
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.8} />
            </button>
          </div>
        )}

        {/* Keep Chat Outline trigger accessible at top-right when header is collapsed */}
        {headerCollapsed && chatOutlineEnabled && (
          <div className="absolute right-3 top-2 z-20">
            <button
              type="button"
              onClick={() => setOutlineOpen((v) => !v)}
              title="对话目录索引"
              aria-label="对话目录索引"
              aria-expanded={outlineOpen}
              className={`apple-glass-pill flex h-7 w-7 items-center justify-center rounded-full transition ${
                outlineOpen
                  ? 'border-apple-accent/50 bg-apple-accent-soft text-apple-accent-text'
                  : 'text-apple-label-secondary hover:text-apple-primary'
              }`}
            >
              <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" aria-hidden="true">
                <circle cx="3.5" cy="5" r="1.25" fill="currentColor" />
                <line
                  x1="7"
                  y1="5"
                  x2="17"
                  y2="5"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
                <circle cx="3.5" cy="10" r="1.25" fill="currentColor" />
                <line
                  x1="7"
                  y1="10"
                  x2="17"
                  y2="10"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
                <circle cx="3.5" cy="15" r="1.25" fill="currentColor" />
                <line
                  x1="7"
                  y1="15"
                  x2="17"
                  y2="15"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        )}

        <div
          ref={scrollBoxRef}
          onScroll={() => {
            if (kindMenuOpen) setKindMenuOpen(false)
            updateScrollIndicator()
          }}
          className="h-full space-y-5 overflow-y-auto px-5 pb-44 pt-5"
        >
        {messages.length === 0 && !streamState && (
          isFullPaperChat ? (
            <div className="flex min-h-[240px] flex-col items-center justify-center py-10 text-center">
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-apple-fill-tertiary text-apple-label-secondary">
                <MessageSquare className="h-5 w-5" />
              </div>
              <div className="text-[14px] font-semibold text-apple-primary">全文自由对话</div>
              <div className="mt-1 text-[12px] text-apple-label-secondary">
                已自动加载当前论文全文作为上下文，请在下方直接提问
              </div>
            </div>
          ) : (
            <div className="rounded-2xl border border-dashed border-apple-separator-strong bg-apple-window/50 p-5 text-center">
              <div className="text-[13px] text-apple-label-secondary">此高亮尚未生成技术拆解</div>
              <button
                type="button"
                onClick={() => void retryBreakdown(thread.id)}
                className="apple-btn-primary mt-3 inline-flex h-8 items-center gap-1.5 rounded-full px-4 text-[13px] font-medium"
              >
                <Sparkles className="h-3.5 w-3.5" />
                立即深度拆解
              </button>
            </div>
          )
        )}

        {(() => {
          const followUpsEnabled =
            appSettings.followUpSuggestionsEnabled ?? DEFAULT_FOLLOWUP_SUGGESTIONS_ENABLED
          const retention = appSettings.followUpRetentionCount ?? DEFAULT_FOLLOWUP_RETENTION_COUNT
          const assistantIds = messages.filter((m) => m.role === 'assistant').map((m) => m.id)
          const visibleFollowUpIds = new Set(
            followUpsEnabled && retention > 0 ? assistantIds.slice(-retention) : []
          )
          return messages.map((msg, idx) => {
          const isHighlighted = highlightedMessageId === msg.id
          if (msg.role === 'user') {
            const msgAttachments = attachmentsByMessageId.get(msg.id) ?? []
            return (
              <div
                key={msg.id}
                ref={(el) => {
                  if (el) messageRefs.current.set(msg.id, el)
                  else messageRefs.current.delete(msg.id)
                }}
                className="flex justify-end scroll-mt-4"
              >
                <div
                  className={`max-w-[85%] rounded-[20px] rounded-br-[6px] bg-apple-accent px-4 py-2.5 text-[13px] leading-relaxed text-white transition ${
                    isHighlighted ? 'ring-2 ring-apple-accent ring-offset-2 ring-offset-apple-content' : ''
                  }`}
                >
                  {msgAttachments.length > 0 && (
                    <div className="mb-2 space-y-1.5">
                      {msgAttachments.map((att) => (
                        <div
                          key={att.id}
                          className="rounded-xl border border-white/20 bg-black/15 px-2.5 py-1.5 text-[12px] text-white/95"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => requestJumpToPage(att.pageNumber)}
                              title={`点击跳转到第 ${att.pageNumber} 页`}
                              className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-white/90 underline-offset-2 hover:underline"
                            >
                              <Link2 className="h-3 w-3 shrink-0" />
                              跨页引用 · p.{att.pageNumber}
                            </button>
                          </div>
                          {att.imageDataUrl && (
                            <img
                              src={att.imageDataUrl}
                              alt={att.label || `第 ${att.pageNumber} 页框选截图`}
                              onClick={() => setLightboxImage(att.imageDataUrl ?? null)}
                              title="点击放大查看引用截图"
                              className="mt-1.5 max-h-28 max-w-full cursor-zoom-in rounded-lg border border-white/25 bg-white p-0.5 object-contain"
                            />
                          )}
                          {att.selectedText.trim() && (
                            <div
                              title={att.selectedText}
                              className="mt-1 line-clamp-3 border-l-2 border-white/55 pl-2 text-[11.5px] leading-relaxed text-white/90"
                            >
                              {att.selectedText}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  {msg.quotedExcerpt && (
                    <div className="mb-1.5 rounded-xl border-l-2 border-white/65 bg-black/15 px-2.5 py-1.5 text-[12px] text-white/90">
                      引用：「{msg.quotedExcerpt}」
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{msg.content}</div>
                </div>
              </div>
            )
          }

          const isFirstAssistant = idx === 0
          return (
            <div
              key={msg.id}
              ref={(el) => {
                if (el) messageRefs.current.set(msg.id, el)
                else messageRefs.current.delete(msg.id)
              }}
              className={`scroll-mt-4 space-y-2 transition ${
                isHighlighted
                  ? '-mx-2.5 rounded-2xl bg-apple-fill-tertiary/70 p-2.5'
                  : idx > 0
                    ? 'border-t border-apple-separator pt-4'
                    : ''
              }`}
            >
              <div className="flex items-center justify-between text-[11px] text-apple-label-tertiary">
                <span className="flex items-center gap-1 font-medium text-apple-label-secondary">
                  <Sparkles className="h-3 w-3 text-apple-label-tertiary" />
                  {isFullPaperChat ? '全文解答' : isFirstAssistant ? '结构化技术拆解' : '追问解答'}
                </span>
                {msg.modelUsed && <span className="max-w-[200px] truncate">{msg.modelUsed}</span>}
              </div>
              <div>
                <StructuredMarkdown
                  content={msg.content}
                  structured={(!isFullPaperChat && isFirstAssistant) || msg.content.includes('## 1.')}
                  showFollowUps={visibleFollowUpIds.has(msg.id)}
                  onClickFollowUp={(q) => void handleSubmitQuestion(q)}
                  onQuoteExcerpt={handleQuoteFromAi}
                  onSendPythonResult={handleSendPythonResult}
                />
              </div>
            </div>
          )
        })
        })()}

        {/* Live Streaming Surface with Subtle Apple Intelligence Glow */}
        {isStreaming && streamState && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[12px]">
              <span className="flex items-center gap-1.5 font-medium text-apple-label-secondary">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-apple-accent-text" />
                {isFullPaperChat ? '正在结合论文全文回答...' : '正在深度拆解技术细节...'}
              </span>
              <button
                type="button"
                onClick={() => void abortThreadStream(thread.id)}
                className="apple-btn-secondary flex h-6 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium hover:border-apple-danger hover:text-apple-danger"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                停止
              </button>
            </div>
            <div className="apple-ai-glow rounded-2xl bg-apple-content p-3.5">
              {streamState.content ? (
                <StructuredMarkdown content={streamState.content} structured={false} streaming />
              ) : (
                <div className="py-4 text-center text-[13px] text-apple-label-secondary">
                  正在组装上下文，静候熊二大人赐教...
                </div>
              )}
            </div>
          </div>
        )}

        {/* Error Box */}
        {streamState?.error && (
          <div className="rounded-2xl border border-apple-danger/30 bg-apple-danger-soft p-3.5 text-[13px] text-apple-primary">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-apple-danger" />
              <div className="flex-1 break-words leading-relaxed">{streamState.error}</div>
            </div>
            <div className="mt-3 flex items-center gap-2">
              {!isFullPaperChat && (
                <button
                  type="button"
                  onClick={() => void retryBreakdown(thread.id)}
                  className="inline-flex h-7 items-center gap-1 rounded-full bg-apple-danger-fill px-3.5 text-[12px] font-medium text-white transition hover:opacity-90"
                >
                  <RefreshCw className="h-3 w-3" />
                  重试
                </button>
              )}
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="apple-btn-secondary inline-flex h-7 items-center gap-1 rounded-full px-3.5 text-[12px] font-medium"
              >
                <Settings className="h-3 w-3" />
                检查模型设置
              </button>
            </div>
          </div>
        )}

        <div ref={scrollEndRef} />
        </div>

        {/* Liquid Glass Chat Outline Floating Card Overlay */}
        {chatOutlineEnabled && outlineOpen && (
          <>
            <div
              onClick={() => setOutlineOpen(false)}
              className="absolute inset-0 z-20"
              aria-hidden="true"
            />
            <div
              className={`apple-glass absolute right-3 z-30 flex max-h-[65%] w-[65%] flex-col overflow-hidden rounded-2xl ${
                headerCollapsed ? 'top-11' : 'top-2'
              }`}
            >
              <div className="flex items-center justify-between border-b border-apple-separator px-3.5 py-2">
                <span className="text-[12px] font-semibold text-apple-primary">对话目录</span>
                <div className="flex items-center gap-1.5">
                  {outlineLoading && (
                    <Loader2 className="h-3 w-3 animate-spin text-apple-label-secondary" />
                  )}
                  <span className="font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                    {outlineEntries.length}
                  </span>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-1">
                {outlineEntries.length === 0 ? (
                  <div className="px-3 py-6 text-center text-[12px] text-apple-label-tertiary">
                    {outlineLoading ? '正在生成目录...' : '暂无已完成对话'}
                  </div>
                ) : (
                  outlineEntries.map((entry) => (
                    <button
                      key={entry.messageId}
                      type="button"
                      onClick={() => handleJumpToOutlineEntry(entry)}
                      className="apple-source-row flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left text-[12px]"
                    >
                      <span className="mt-0.5 shrink-0 font-mono text-[11px] tabular-nums text-apple-label-tertiary">
                        {String(entry.index).padStart(2, '0')}
                      </span>
                      <span className="line-clamp-2 flex-1 leading-snug text-apple-primary">
                        <InlineMarkdown text={entry.title} />
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </>
        )}

        {/* Floating Liquid Glass Bottom Composer Stack */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-apple-content via-apple-content/90 to-transparent px-3 pb-3 pt-6">
          {/* Liquid Glass Floating Scroll-to-Bottom Button (always clear of composer) */}
          {showScrollBottom && (
            <div className="mb-2 flex justify-end">
              <button
                type="button"
                onClick={scrollToBottom}
                aria-label="滚动到底部"
                title="滚动到底部"
                className="apple-glass-pill pointer-events-auto relative flex h-8 w-8 items-center justify-center rounded-full text-apple-label-secondary transition hover:text-apple-primary"
              >
                <ArrowDown className="h-4 w-4" />
                {isStreaming && (
                  <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full bg-apple-accent ring-2 ring-apple-content" />
                )}
              </button>
            </div>
          )}

          <div data-chat-composer className="pointer-events-auto space-y-2">
            {/* Per-chat model selector shown clearly above composer before first message is sent */}
            {showPreSendModelPicker && (
              <div className="flex items-center justify-between gap-2 rounded-full border border-apple-separator-strong bg-apple-elevated px-3.5 py-1.5 shadow-apple-sm">
                <span className="flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-apple-primary">
                  <Cpu className="h-3.5 w-3.5 text-apple-label-secondary" />
                  本次对话模型
                </span>
                {modelProfiles.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(true)}
                    className="text-[12px] font-medium text-apple-warning hover:underline"
                  >
                    请先配置模型
                  </button>
                ) : (
                  <select
                    value={activeChatProfile?.id ?? ''}
                    onChange={(e) => {
                      const nextId = e.target.value || null
                      void updateThreadMeta(thread.id, { modelProfileId: nextId })
                    }}
                    aria-label="选择本次对话模型"
                    className="h-6 max-w-[220px] truncate rounded-full bg-apple-fill-tertiary px-2.5 text-[12px] font-medium text-apple-primary focus:outline-none"
                  >
                    {modelProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.supportsVision ? ' · 视觉' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            {/* Quick technical follow-up shortcuts (hidden in full-paper pure chat) */}
            {!isFullPaperChat && (
              <div className="flex flex-wrap gap-1.5">
                {QUICK_FOLLOWUPS.map((item) => (
                  <button
                    type="button"
                    key={item.label}
                    onClick={() => void handleSubmitQuestion(item.prompt)}
                    className="apple-glass-pill h-7 rounded-full px-3 text-[11px] font-medium text-apple-label-secondary transition hover:text-apple-primary"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}

            {/* Queued Follow-Up Questions Stack (processed strictly after earlier turns finish) */}
            {queuedItems.length > 0 && (
              <div className="apple-glass-pill rounded-2xl px-3 py-2 text-[11.5px] text-apple-primary">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium text-apple-label-secondary">
                    <Clock className="h-3 w-3 shrink-0 text-apple-accent-text" />
                    <span>
                      {isQueuePaused
                        ? `队列已暂停 (${queuedItems.length})`
                        : `排队提问 (${queuedItems.length}) · 前序输出完毕后依次处理`}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isQueuePaused && !isStreaming && (
                      <button
                        type="button"
                        onClick={() => void resumeQueuedFollowUps(thread.id)}
                        className="inline-flex items-center gap-1 rounded-full bg-apple-accent-soft px-2 py-0.5 text-[11px] font-medium text-apple-accent-text hover:opacity-90"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" />
                        继续处理
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => clearQueuedFollowUps(thread.id)}
                      className="rounded-full px-1.5 py-0.5 text-[11px] text-apple-label-tertiary hover:bg-apple-hover hover:text-apple-danger"
                    >
                      清空
                    </button>
                  </div>
                </div>
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {queuedItems.map((item, idx) => (
                    <div
                      key={item.id}
                      className="flex items-start justify-between gap-2 rounded-xl border border-apple-separator bg-apple-content/90 px-2.5 py-1.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-1.5">
                          <span className="shrink-0 font-mono text-[10.5px] font-semibold tabular-nums text-apple-label-tertiary">
                            #{idx + 1}
                          </span>
                          <span className="line-clamp-2 text-[12px] leading-snug text-apple-primary">
                            {item.question}
                          </span>
                        </div>
                        {item.quotedExcerpt && (
                          <div className="mt-0.5 truncate pl-5 text-[10.5px] text-apple-label-tertiary">
                            引用：「{item.quotedExcerpt}」
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            removeQueuedFollowUp(thread.id, item.id)
                            setQuestion(item.question)
                            if (item.quotedExcerpt) setQuotedExcerpt(item.quotedExcerpt)
                            setTimeout(() => inputRef.current?.focus(), 20)
                          }}
                          aria-label="撤回编辑该排队提问"
                          title="撤回至输入框编辑"
                          className="flex h-5 w-5 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-hover hover:text-apple-primary"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeQueuedFollowUp(thread.id, item.id)}
                          aria-label="取消该排队提问"
                          title="移出队列"
                          className="flex h-5 w-5 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-danger-soft hover:text-apple-danger"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Pending cross-page attachments queued for THIS next follow-up (always visible even when header is collapsed) */}
            {pendingAttachments.length > 0 && (
              <div className="apple-glass-pill rounded-2xl px-3 py-2 text-[11.5px] text-apple-primary">
                <div className="mb-1 flex items-center gap-1 font-medium text-apple-accent-text">
                  <Link2 className="h-3 w-3 shrink-0" />
                  <span>
                    本次追问将自动附带 {pendingAttachments.length} 条跨页引用
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {pendingAttachments.map((att) => (
                    <div
                      key={att.id}
                      className="flex items-center gap-1.5 rounded-full border border-apple-separator bg-apple-content px-2 py-0.5 text-[11.5px] text-apple-primary"
                    >
                      {att.imageDataUrl && (
                        <img
                          src={att.imageDataUrl}
                          alt={att.label}
                          onClick={() => setLightboxImage(att.imageDataUrl ?? null)}
                          className="h-4 w-6 cursor-zoom-in rounded border border-apple-separator bg-white object-cover"
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => requestJumpToPage(att.pageNumber)}
                        className="max-w-[150px] truncate text-left hover:text-apple-accent-text"
                        title={`点击跳转到第 ${att.pageNumber} 页：${att.selectedText || att.label}`}
                      >
                        <span className="font-mono font-semibold tabular-nums text-apple-label-secondary">
                          p.{att.pageNumber}
                        </span>{' '}
                        {att.selectedText ? att.selectedText.slice(0, 22) : '框选截图'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteAttachmentFromThread(thread.id, att.id)}
                        aria-label="移除待附带引用"
                        title="移除该引用"
                        className="flex h-4 w-4 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-danger-soft hover:text-apple-danger"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Active Quote-to-Branch pill */}
            {quotedExcerpt && (
              <div className="apple-glass-pill flex items-start justify-between gap-2 rounded-2xl px-3.5 py-2 text-[12px] text-apple-primary">
                <div className="line-clamp-2">
                  <span className="font-semibold text-apple-label-secondary">追问引用：</span>「{quotedExcerpt}」
                </div>
                <button
                  type="button"
                  onClick={() => setQuotedExcerpt(null)}
                  aria-label="取消引用"
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-apple-label-tertiary hover:bg-apple-hover hover:text-apple-primary"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <div className="apple-glass-pill flex items-end gap-2 rounded-[22px] p-2 transition focus-within:border-apple-accent focus-within:ring-2 focus-within:ring-apple-accent/25">
              <textarea
                ref={inputRef}
                rows={2}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return
                  if (matchesShortcut(e, appSettings.shortcuts.sendFollowUp)) {
                    e.preventDefault()
                    void handleSubmitQuestion()
                  }
                }}
                placeholder={
                  isFullPaperChat
                    ? '向熊二大人请教论文全文...'
                    : '继续向熊二大人请教这处技术细节（可在上方回答中划词点「追问此句」）...'
                }
                className="flex-1 resize-none border-0 bg-transparent px-2 py-0.5 text-[13px] leading-relaxed text-apple-primary placeholder:text-apple-label-tertiary focus:outline-none"
              />
              <button
                type="button"
                disabled={!question.trim()}
                onClick={() => void handleSubmitQuestion()}
                aria-label={isStreaming || queuedItems.length > 0 ? '加入提问队列' : '发送追问'}
                className="apple-btn-primary flex h-8 w-8 shrink-0 items-center justify-center rounded-full disabled:opacity-35"
                title={
                  isStreaming || queuedItems.length > 0
                    ? `加入提问队列 (${formatShortcutDisplay(appSettings.shortcuts.sendFollowUp)}) · 前序输出完毕后自动处理`
                    : `发送追问 (${formatShortcutDisplay(appSettings.shortcuts.sendFollowUp)})`
                }
              >
                {isStreaming || queuedItems.length > 0 ? (
                  <Clock className="h-3.5 w-3.5" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
            <div className="flex items-center justify-between gap-2 px-1 text-[11px] text-apple-label-tertiary">
              <span
                title="虔诚膜拜熊二大人，熊二大人千古！"
                className="truncate text-apple-label-tertiary/75"
              >
                熊二大人教你读论文
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <CornerDownLeft className="h-3 w-3" />{' '}
                {formatShortcutDisplay(appSettings.shortcuts.sendFollowUp)}{' '}
                {isStreaming || queuedItems.length > 0 ? '加入排队' : '发送'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Image Lightbox */}
      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setLightboxImage(null)}
          className="apple-backdrop fixed inset-0 z-50 flex items-center justify-center p-8 pt-12"
        >
          <img
            src={lightboxImage}
            alt="框选放大图"
            className="max-h-full max-w-full rounded-2xl bg-white p-2 shadow-apple-lg"
          />
        </div>
      )}
    </div>
  )
}
