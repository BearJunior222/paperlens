import path from 'path'
import { v4 as uuidv4 } from 'uuid'
import type {
  BreakdownDepth,
  ContentKind,
  ModelProfile,
  SendFollowUpInput,
  StartBreakdownInput,
  StreamEvent
} from '@shared/types'
import {
  extractVisibleStreamingPrefix,
  parseHiddenOcrTranscript,
  stripTrailingFollowUpSection
} from '@shared/markdown-utils'
import type { PaperLensDatabase } from '../db/database'
import type { PaperImporter } from './paper-importer'
import {
  assembleContextPacketWithMeta,
  assembleFocusedPaperContext,
  assembleFullPaperContext,
  isBroadFullPaperQuestion
} from './context-assembler'
import {
  sanitizeMessagesForTrace,
  type PromptTraceContextStats,
  type PromptTraceKind,
  type PromptTraceLogger
} from './prompt-trace-logger'
import {
  appendFollowUpSection,
  buildFollowUpAnchorMessage,
  buildFollowUpSystemPrompt,
  buildFollowUpUserPrompt,
  buildFullPaperChatSystemPrompt,
  buildGroundedFollowUpGeneratorMessages,
  buildInitialUserPrompt,
  buildSystemPrompt,
  parseGroundedFollowUpResponse,
  type GroundedFollowUpGeneratorInput
} from './prompts/breakdown-prompts'
import {
  HttpStatusError,
  ImageUrlRequiredError,
  streamOpenAIChat,
  type OpenAIChatMessage,
  type OpenAIMessageContent
} from './llm-client'
import {
  extractPythonCodeBlocks,
  isRunnablePythonScript,
  replacePythonCodeBlockInMarkdown,
  verifyAndHealPythonCode
} from './python-self-healer'

const FOLLOWUP_GENERATOR_TIMEOUT_MS = 25_000

interface QueuedFollowUpGeneratorTask {
  requestId: string
  threadId: string
  messageId: string
  profile: ModelProfile
  input: GroundedFollowUpGeneratorInput
  emit: (event: StreamEvent) => void
}

interface QueuedPythonVerifyTask {
  requestId: string
  threadId: string
  messageId: string
  profile: ModelProfile
  codes: string[]
  emit: (event: StreamEvent) => void
}

export class BreakdownOrchestrator {
  private readonly db: PaperLensDatabase
  private readonly importer: PaperImporter
  private readonly traceLogger?: PromptTraceLogger
  private readonly dataRoot?: string
  private readonly activeControllers = new Map<string, AbortController>()
  private followUpQueue: QueuedFollowUpGeneratorTask[] = []
  private activeFollowUpTask: {
    messageId: string
    threadId: string
    controller: AbortController
  } | null = null
  private drainingFollowUpQueue = false
  private pythonVerifyQueue: QueuedPythonVerifyTask[] = []
  private activePythonVerifyTask: {
    messageId: string
    threadId: string
    controller: AbortController
  } | null = null
  private drainingPythonVerifyQueue = false

  constructor(
    db: PaperLensDatabase,
    importer: PaperImporter,
    traceLogger?: PromptTraceLogger,
    dataRoot?: string
  ) {
    this.db = db
    this.importer = importer
    this.traceLogger = traceLogger
    this.dataRoot = dataRoot
  }

  abortRequest(requestId: string): void {
    const controller = this.activeControllers.get(requestId)
    if (controller) {
      controller.abort()
      this.activeControllers.delete(requestId)
    }
  }

  abortFollowUpTasksForThread(threadId: string): void {
    this.followUpQueue = this.followUpQueue.filter((t) => t.threadId !== threadId)
    if (this.activeFollowUpTask && this.activeFollowUpTask.threadId === threadId) {
      this.activeFollowUpTask.controller.abort()
    }
    this.pythonVerifyQueue = this.pythonVerifyQueue.filter((t) => t.threadId !== threadId)
    if (this.activePythonVerifyTask && this.activePythonVerifyTask.threadId === threadId) {
      this.activePythonVerifyTask.controller.abort()
    }
  }

  private enqueuePythonAutoVerify(task: QueuedPythonVerifyTask): void {
    this.pythonVerifyQueue.push(task)
    if (!this.drainingPythonVerifyQueue) {
      void this.drainPythonVerifyQueue()
    }
  }

  private async drainPythonVerifyQueue(): Promise<void> {
    if (this.drainingPythonVerifyQueue) return
    this.drainingPythonVerifyQueue = true
    try {
      while (this.pythonVerifyQueue.length > 0) {
        const task = this.pythonVerifyQueue.shift()!
        await this.executePythonAutoVerifyTask(task)
      }
    } finally {
      this.drainingPythonVerifyQueue = false
    }
  }

  private async executePythonAutoVerifyTask(task: QueuedPythonVerifyTask): Promise<void> {
    if (!this.dataRoot) return
    const latestSettings = this.db.getAppSettings()
    if (!latestSettings.autoVerifyPythonCode || !latestSettings.pythonPath.trim()) return

    const controller = new AbortController()
    this.activePythonVerifyTask = {
      messageId: task.messageId,
      threadId: task.threadId,
      controller
    }
    const sandboxRoot = path.join(this.dataRoot, 'sandbox')
    const mplConfigDir = path.join(this.dataRoot, 'mpl-cache')
    const repairProfile = this.db.getPreferredProfile(false) ?? task.profile

    try {
      for (const originalCode of task.codes) {
        if (controller.signal.aborted) break
        if (!this.db.getMessage(task.messageId) || !this.db.getThread(task.threadId)) break

        await verifyAndHealPythonCode({
          pythonPath: latestSettings.pythonPath,
          code: originalCode,
          sandboxRoot,
          mplConfigDir,
          profile: repairProfile,
          maxRepairRounds: 3,
          messageId: task.messageId,
          threadId: task.threadId,
          signal: controller.signal,
          onProgress: (progress) => {
            if (controller.signal.aborted) return
            task.emit({
              requestId: task.requestId,
              threadId: task.threadId,
              messageId: task.messageId,
              type: 'python_verify',
              pythonVerify: progress
            })
          },
          onPersistRepairedCode: (repairedCode) => {
            const latestMsg = this.db.getMessage(task.messageId)
            if (!latestMsg) return null
            const nextContent = replacePythonCodeBlockInMarkdown(
              latestMsg.content,
              originalCode,
              repairedCode
            )
            if (!nextContent) return null
            const updated = this.db.updateMessageContent(task.messageId, nextContent)
            if (updated) {
              task.emit({
                requestId: task.requestId,
                threadId: task.threadId,
                messageId: updated.id,
                type: 'message_updated',
                content: updated.content
              })
            }
            return updated?.content ?? null
          }
        })
      }
    } catch {
      // Silent best-effort: never interrupt user reading/chat if background auto-verify fails
    } finally {
      if (this.activePythonVerifyTask?.messageId === task.messageId) {
        this.activePythonVerifyTask = null
      }
    }
  }

  abortAllFollowUpTasks(): void {
    this.followUpQueue = []
    if (this.activeFollowUpTask) {
      this.activeFollowUpTask.controller.abort()
    }
  }

  getFollowUpQueueStats(): { queued: number; active: number } {
    return {
      queued: this.followUpQueue.length,
      active: this.activeFollowUpTask ? 1 : 0
    }
  }

  private enqueueFollowUpGeneration(task: QueuedFollowUpGeneratorTask): void {
    const settings = this.db.getAppSettings()
    if (!settings.followUpSuggestionsEnabled || settings.followUpRetentionCount <= 0) {
      return
    }
    this.followUpQueue.push(task)
    void this.drainFollowUpQueue()
  }

  private async drainFollowUpQueue(): Promise<void> {
    if (this.drainingFollowUpQueue) return
    this.drainingFollowUpQueue = true
    try {
      while (this.followUpQueue.length > 0) {
        const task = this.followUpQueue.shift()!
        await this.executeFollowUpGeneratorTask(task)
      }
    } finally {
      this.drainingFollowUpQueue = false
      this.activeFollowUpTask = null
    }
  }

  private async executeFollowUpGeneratorTask(task: QueuedFollowUpGeneratorTask): Promise<void> {
    const initialSettings = this.db.getAppSettings()
    if (!initialSettings.followUpSuggestionsEnabled || initialSettings.followUpRetentionCount <= 0) {
      return
    }

    // Skip immediately if the thread or message was already deleted
    if (!this.db.getThread(task.threadId) || !this.db.getMessage(task.messageId)) {
      return
    }

    const controller = new AbortController()
    this.activeFollowUpTask = {
      messageId: task.messageId,
      threadId: task.threadId,
      controller
    }
    const timer = setTimeout(() => controller.abort(), FOLLOWUP_GENERATOR_TIMEOUT_MS)

    try {
      const messages = buildGroundedFollowUpGeneratorMessages(task.input)
      const raw = await streamOpenAIChat({
        profile: task.profile,
        messages,
        temperature: 0.3,
        stream: false,
        signal: controller.signal,
        onDelta: () => {}
      })
      if (controller.signal.aborted) return

      const followUps = parseGroundedFollowUpResponse(raw)
      this.traceLogger?.append({
        kind: 'recommended_followups',
        threadId: task.threadId,
        modelId: task.profile.modelId,
        selectedText: task.input.selectedExcerpt,
        quotedExcerpt: task.input.quotedExcerpt ?? null,
        userQuestion: task.input.userQuestion,
        promptMessages: sanitizeMessagesForTrace(messages),
        outputPreview: raw,
        parsedFollowUps: followUps
      })
      if (followUps.length === 0) return

      // Re-verify persistence target still exists right before saving
      const latestMsg = this.db.getMessage(task.messageId)
      if (!latestMsg || !this.db.getThread(task.threadId)) return

      const latestSettings = this.db.getAppSettings()
      const latestRetention = latestSettings.followUpRetentionCount
      if (!latestSettings.followUpSuggestionsEnabled || latestRetention <= 0) return

      const updatedContent = appendFollowUpSection(latestMsg.content, followUps)
      const savedMsg = this.db.updateMessageContent(task.messageId, updatedContent)
      if (savedMsg) {
        task.emit({
          requestId: task.requestId,
          threadId: task.threadId,
          messageId: savedMsg.id,
          type: 'message_updated',
          content: savedMsg.content
        })
      }

      // Prune older assistant messages in this thread beyond latest `latestRetention`
      const pruned = this.db.pruneOldFollowUpsInThread(task.threadId, latestRetention)
      for (const oldMsg of pruned) {
        task.emit({
          requestId: task.requestId,
          threadId: task.threadId,
          messageId: oldMsg.id,
          type: 'message_updated',
          content: oldMsg.content
        })
      }
    } catch {
      // Silent best-effort: never interrupt user reading/chat if follow-up suggestion generation fails
    } finally {
      clearTimeout(timer)
      if (this.activeFollowUpTask?.messageId === task.messageId) {
        this.activeFollowUpTask = null
      }
    }
  }

  private resolveProfile(requireVision: boolean, profileId?: string | null): ModelProfile {
    const profile =
      (profileId ? this.db.getModelProfile(profileId) : null) ??
      this.db.getPreferredProfile(requireVision)

    if (!profile) {
      throw new Error('尚未配置 AI 模型，请点击右上角「全局设置」添加 OpenAI 兼容接口配置。')
    }
    if (requireVision && !profile.supportsVision) {
      throw new Error(
        `当前模型「${profile.name}」未启用视觉能力，无法解析区域框选截图。请在「模型设置」中为支持多模态的模型勾选「支持视觉/图片」。`
      )
    }
    return profile
  }

  private buildUserContent(text: string, imageDataUrls: string[]): OpenAIMessageContent {
    if (imageDataUrls.length === 0) return text
    return [
      { type: 'text', text },
      ...imageDataUrls.map((url) => ({
        type: 'image_url' as const,
        image_url: { url, detail: 'high' as const }
      }))
    ]
  }

  async runBreakdown(
    input: StartBreakdownInput,
    emit: (event: StreamEvent) => void
  ): Promise<{ requestId: string }> {
    const thread = this.db.getThread(input.threadId)
    if (!thread) {
      throw new Error('找不到对应的拆解线程')
    }
    const paper = this.db.getPaper(thread.paperId)
    if (!paper) {
      throw new Error('找不到对应的文献记录')
    }

    const depthMode: BreakdownDepth = input.depthMode ?? thread.depthMode
    const contentKind: ContentKind = input.contentKind ?? thread.contentKind
    if (depthMode !== thread.depthMode || contentKind !== thread.contentKind) {
      this.db.updateThread(thread.id, { depthMode, contentKind })
    }

    const imageDataUrl = this.importer.readImageAsDataUrl(thread.imagePath, paper.id)
    const attachments = this.db.listThreadAttachments(thread.id)
    const unboundInitialIds = attachments.filter((a) => !a.messageId).map((a) => a.id)
    if (unboundInitialIds.length > 0) {
      this.db.bindAttachmentsToMessage(unboundInitialIds, '__initial__')
    }
    const hydratedAttachments = attachments.map((a) => ({
      ...a,
      messageId: a.messageId ?? '__initial__',
      imageDataUrl: this.importer.readImageAsDataUrl(a.imagePath, paper.id)
    }))
    const allImages = [
      ...(imageDataUrl ? [imageDataUrl] : []),
      ...hydratedAttachments
        .map((a) => a.imageDataUrl)
        .filter((u): u is string => Boolean(u))
    ]

    const needsVision = allImages.length > 0
    const profile = this.resolveProfile(needsVision, input.profileId ?? thread.modelProfileId)
    const effectivePersona = this.db.resolveEffectivePaperPersona(paper.id)

    if (thread.selectionType === 'chat') {
      throw new Error('全文纯聊天窗口请直接在下方输入框发送问题')
    }

    const pages = this.db.getPaperPages(paper.id)
    const { packet: context, surroundingMatched } = assembleContextPacketWithMeta(
      paper,
      pages,
      thread.pageNumber,
      thread.selectedText,
      {
        attachedTexts: hydratedAttachments.map((a) => a.selectedText)
      }
    )

    const appSettings = this.db.getAppSettings()
    const wantHiddenOcr =
      appSettings.visionHandoffToText &&
      thread.selectionType === 'region' &&
      Boolean(imageDataUrl)

    const systemPrompt = buildSystemPrompt(
      contentKind,
      depthMode,
      effectivePersona,
      wantHiddenOcr
    )
    const initialUserText = buildInitialUserPrompt({
      pageNumber: thread.pageNumber,
      selectionType: thread.selectionType,
      selectedText: thread.selectedText,
      hasImage: Boolean(imageDataUrl),
      context,
      attachments: hydratedAttachments.map((a) => ({
        pageNumber: a.pageNumber,
        selectionType: a.selectionType,
        selectedText: a.selectedText,
        hasImage: Boolean(a.imageDataUrl),
        label: a.label
      }))
    })

    const llmMessages: OpenAIChatMessage[] = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: this.buildUserContent(initialUserText, allImages)
      }
    ]

    const requestId = uuidv4()
    const controller = new AbortController()
    this.activeControllers.set(requestId, controller)

    void this.executeStream({
      requestId,
      paperId: paper.id,
      threadId: thread.id,
      profile,
      messages: llmMessages,
      fallbackImages: allImages,
      extractHiddenOcr: wantHiddenOcr,
      followUpSeed: {
        mode: 'initial',
        selectedExcerpt: (thread.ocrText || thread.selectedText || '').trim().slice(0, 1500),
        attachedExcerpts: hydratedAttachments
          .map((a) => a.selectedText.trim())
          .filter(Boolean)
          .slice(0, 4)
      },
      traceMeta: {
        kind: 'breakdown',
        pageNumber: thread.pageNumber,
        selectedText: thread.selectedText,
        contextStats: {
          selectedLen: thread.selectedText.length,
          surroundingMatched,
          surroundingLen: context.surroundingText.length,
          surroundingPreview: context.surroundingText,
          abstractLen: context.paperAbstract.length,
          notations: context.relevantNotations.map((n) => n.symbol),
          crossRefs: context.crossReferences.map((r) => `${r.label}@p.${r.pageNumber}`),
          relatedDefs: (context.relatedDefinitions ?? []).map((d) => `${d.term}@p.${d.pageNumber}`),
          outlineCount: context.paperOutline?.length ?? 0
        }
      },
      controller,
      emit
    })

    return { requestId }
  }

  async runFollowUp(
    input: SendFollowUpInput,
    emit: (event: StreamEvent) => void
  ): Promise<{ requestId: string }> {
    const thread = this.db.getThread(input.threadId)
    if (!thread) {
      throw new Error('找不到对应的拆解线程')
    }
    const paper = this.db.getPaper(thread.paperId)
    if (!paper) {
      throw new Error('找不到对应的文献记录')
    }

    const trimmedQuestion = input.question.trim()
    if (!trimmedQuestion) {
      throw new Error('追问内容不能为空')
    }

    const imageDataUrl = this.importer.readImageAsDataUrl(thread.imagePath, paper.id)
    const attachments = this.db.listThreadAttachments(thread.id)
    const hydratedAttachments = attachments.map((a) => ({
      ...a,
      imageDataUrl: this.importer.readImageAsDataUrl(a.imagePath, paper.id)
    }))

    const pages = this.db.getPaperPages(paper.id)
    const history = this.db.listThreadMessages(thread.id)

    // Partition cross-page attachments using explicit message_id binding:
    // unbound attachments (messageId == null) belong to THIS follow-up turn even if added while a prior reply streamed.
    const pendingAttachments = hydratedAttachments.filter((a) => !a.messageId)
    const earlierAttachments = hydratedAttachments.filter((a) => Boolean(a.messageId))

    const pendingAttachmentImages = pendingAttachments
      .map((a) => a.imageDataUrl)
      .filter((u): u is string => Boolean(u))
    const earlierAttachmentImages = earlierAttachments
      .map((a) => a.imageDataUrl)
      .filter((u): u is string => Boolean(u))

    const appSettings = this.db.getAppSettings()
    const defaultTextProfile = this.db.getPreferredProfile(false)
    const hasVisionOutput =
      Boolean(thread.ocrText) || history.some((m) => m.role === 'assistant')
    const handoffToText =
      appSettings.visionHandoffToText &&
      thread.selectionType === 'region' &&
      hasVisionOutput &&
      pendingAttachmentImages.length === 0 &&
      !input.profileId &&
      Boolean(defaultTextProfile)

    const anchorImages = handoffToText
      ? []
      : [...(imageDataUrl ? [imageDataUrl] : []), ...earlierAttachmentImages]
    const followUpImages = pendingAttachmentImages
    const needsVision = anchorImages.length > 0 || followUpImages.length > 0
    const profile = handoffToText
      ? defaultTextProfile!
      : this.resolveProfile(needsVision, input.profileId ?? thread.modelProfileId)
    const effectivePersona = this.db.resolveEffectivePaperPersona(paper.id)

    // Persist the user's follow-up turn immediately and bind pending cross-page references to this turn
    const userMsg = this.db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'user',
      content: trimmedQuestion,
      quotedExcerpt: input.quotedExcerpt ?? null
    })
    if (pendingAttachments.length > 0) {
      this.db.bindAttachmentsToMessage(
        pendingAttachments.map((a) => a.id),
        userMsg.id
      )
    }

    // Auto-name a full-paper chat thread from its first user message
    if (thread.selectionType === 'chat' && history.length === 0 && thread.title === '全文对话') {
      const autoTitle = trimmedQuestion.replace(/\s+/g, ' ').slice(0, 28)
      if (autoTitle) {
        this.db.updateThread(thread.id, { title: autoTitle })
      }
    }

    const llmMessages: OpenAIChatMessage[] = []
    let selectionAnchorReminder: { pageNumber: number; label: string; text: string } | null = null
    let followUpContextStats: PromptTraceContextStats = {
      selectedLen: thread.selectedText.length,
      historyReplayedCount: Math.min(history.length, 6)
    }

    if (thread.selectionType === 'chat') {
      const hasExplicitSelection =
        Boolean(input.quotedExcerpt?.trim()) || pendingAttachments.length > 0
      const hasFocusedSignal =
        hasExplicitSelection || (history.length > 0 && !isBroadFullPaperQuestion(trimmedQuestion))

      const primaryFocusText = [
        input.quotedExcerpt ?? '',
        ...pendingAttachments.map((a) => `${a.label} ${a.selectedText}`),
        trimmedQuestion
      ]
        .map((s) => s.trim())
        .filter(Boolean)
        .join('\n')

      const secondaryFocusText =
        !hasExplicitSelection && history.length > 0
          ? stripTrailingFollowUpSection(history[history.length - 1].content).slice(0, 300)
          : ''

      const paperContextText = hasFocusedSignal
        ? assembleFocusedPaperContext({
            paper,
            pages,
            focusText: primaryFocusText,
            secondaryFocusText,
            priorityPages: [
              ...pendingAttachments.map((a) => a.pageNumber),
              ...earlierAttachments.map((a) => a.pageNumber)
            ],
            maxChars: hasExplicitSelection ? 4200 : 6000,
            maxPages: hasExplicitSelection ? 2 : 3,
            includeOutline: !hasExplicitSelection
          })
        : assembleFullPaperContext(paper, pages, 28000)

      followUpContextStats = {
        selectedLen: (input.quotedExcerpt ?? '').trim().length,
        surroundingLen: paperContextText.length,
        focusedMode: hasFocusedSignal,
        historyReplayedCount: Math.min(history.length, 6)
      }

      const primaryFocusExcerpt = [
        input.quotedExcerpt?.trim() || '',
        ...pendingAttachments.map((a) => a.selectedText.trim()).filter(Boolean)
      ]
        .filter(Boolean)
        .join('\n')

      let systemContent = buildFullPaperChatSystemPrompt(
        paperContextText,
        effectivePersona,
        hasFocusedSignal,
        primaryFocusExcerpt || null
      )
      // Keep earlier cross-page references in system context so we NEVER emit consecutive `user` turns
      if (earlierAttachments.length > 0) {
        const earlierLines = earlierAttachments.map((a, idx) => {
          const textPart = a.selectedText
            ? `「${a.selectedText.slice(0, 600)}」`
            : a.imageDataUrl
              ? '（跨页框选截图）'
              : ''
          return `- 历史引用 ${idx + 1}（第 ${a.pageNumber} 页，${a.label}）：${textPart}`
        })
        systemContent += `\n\n【本对话此前已追加的跨页参考引用】\n${earlierLines.join('\n')}`
      }
      llmMessages.push({ role: 'system', content: systemContent })
    } else {
      const effectiveAnchorText = thread.selectedText.trim() || thread.ocrText?.trim() || ''
      const { packet: context, surroundingMatched } = assembleContextPacketWithMeta(
        paper,
        pages,
        thread.pageNumber,
        effectiveAnchorText,
        {
          compactForFollowUp: true,
          followUpQuestion: trimmedQuestion,
          quotedExcerpt: input.quotedExcerpt,
          attachedTexts: pendingAttachments.map((a) => a.selectedText)
        }
      )
      followUpContextStats = {
        selectedLen: effectiveAnchorText.length,
        surroundingMatched,
        surroundingLen: context.surroundingText.length,
        surroundingPreview: context.surroundingText,
        abstractLen: context.paperAbstract.length,
        notations: context.relevantNotations.map((n) => n.symbol),
        crossRefs: context.crossReferences.map((r) => `${r.label}@p.${r.pageNumber}`),
        historyReplayedCount: Math.min(history.length, 6)
      }
      // Use a clean single-copy anchor message (NO duplicated formatContextBlock and NO old breakdown command)
      const anchorPrompt = buildFollowUpAnchorMessage({
        pageNumber: thread.pageNumber,
        selectionType: thread.selectionType,
        selectedText: thread.selectedText,
        hasImage: handoffToText ? false : Boolean(imageDataUrl),
        ocrText: handoffToText ? thread.ocrText : null,
        attachments: earlierAttachments.map((a) => ({
          pageNumber: a.pageNumber,
          selectionType: a.selectionType,
          selectedText: a.selectedText,
          hasImage: Boolean(a.imageDataUrl),
          label: a.label
        }))
      })
      llmMessages.push(
        {
          role: 'system',
          content: buildFollowUpSystemPrompt(context, effectivePersona, {
            pageNumber: thread.pageNumber,
            selectionType: thread.selectionType,
            selectedText: thread.selectedText,
            ocrText: thread.ocrText
          })
        },
        { role: 'user', content: this.buildUserContent(anchorPrompt, anchorImages) }
      )

      if (effectiveAnchorText) {
        selectionAnchorReminder = {
          pageNumber: thread.pageNumber,
          label: thread.selectionType === 'region' ? '框选区域' : '划选原文',
          text: effectiveAnchorText
        }
      }
    }

    // Replay recent turns (up to 6 turns) with their bound cross-page references and strip old trailing follow-up chips
    const replayedHistory = history.slice(-6)
    const earlierByMessageId = new Map<string, typeof earlierAttachments>()
    for (const att of earlierAttachments) {
      if (!att.messageId || att.messageId === '__initial__') continue
      const list = earlierByMessageId.get(att.messageId) ?? []
      list.push(att)
      earlierByMessageId.set(att.messageId, list)
    }
    for (const msg of replayedHistory) {
      if (msg.role === 'user') {
        const msgAtts = (earlierByMessageId.get(msg.id) ?? []).map((a) => ({
          pageNumber: a.pageNumber,
          selectionType: a.selectionType,
          selectedText: a.selectedText,
          hasImage: Boolean(a.imageDataUrl),
          label: a.label
        }))
        llmMessages.push({
          role: 'user',
          content: buildFollowUpUserPrompt(msg.content, msg.quotedExcerpt, msgAtts)
        })
      } else {
        llmMessages.push({
          role: 'assistant',
          content: stripTrailingFollowUpSection(msg.content)
        })
      }
    }

    // Attach newly added cross-page references and primary selection anchor directly onto THIS follow-up turn
    const followUpPromptText = buildFollowUpUserPrompt(
      trimmedQuestion,
      input.quotedExcerpt,
      pendingAttachments.map((a) => ({
        pageNumber: a.pageNumber,
        selectionType: a.selectionType,
        selectedText: a.selectedText,
        hasImage: Boolean(a.imageDataUrl),
        label: a.label
      })),
      selectionAnchorReminder
    )
    llmMessages.push({
      role: 'user',
      content: this.buildUserContent(followUpPromptText, followUpImages)
    })

    const requestId = uuidv4()
    const controller = new AbortController()
    this.activeControllers.set(requestId, controller)

    void this.executeStream({
      requestId,
      paperId: paper.id,
      threadId: thread.id,
      profile,
      messages: llmMessages,
      fallbackImages: [...followUpImages, ...anchorImages],
      followUpSeed: {
        mode: thread.selectionType === 'chat' ? 'chat' : 'followup',
        userQuestion: trimmedQuestion.slice(0, 800),
        quotedExcerpt: input.quotedExcerpt ? input.quotedExcerpt.trim().slice(0, 500) : null,
        attachedExcerpts: pendingAttachments
          .map((a) => a.selectedText.trim())
          .filter(Boolean)
          .slice(0, 4)
      },
      traceMeta: {
        kind: 'followup',
        pageNumber: thread.pageNumber,
        selectedText: thread.selectedText.trim() || thread.ocrText?.trim() || '',
        quotedExcerpt: input.quotedExcerpt ?? null,
        userQuestion: trimmedQuestion,
        contextStats: followUpContextStats
      },
      controller,
      emit
    })

    return { requestId }
  }

  private stripImageDetail(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      return {
        ...msg,
        content: msg.content.map((part) =>
          part.type === 'image_url'
            ? { type: 'image_url' as const, image_url: { url: part.image_url.url } }
            : part
        )
      }
    })
  }

  private async executeStream(params: {
    requestId: string
    paperId: string
    threadId: string
    profile: ModelProfile
    messages: OpenAIChatMessage[]
    fallbackImages?: string[]
    extractHiddenOcr?: boolean
    followUpSeed?: Omit<GroundedFollowUpGeneratorInput, 'assistantReply'>
    traceMeta?: {
      kind: PromptTraceKind
      pageNumber?: number
      selectedText?: string
      quotedExcerpt?: string | null
      userQuestion?: string
      contextStats?: PromptTraceContextStats
    }
    controller: AbortController
    emit: (event: StreamEvent) => void
  }): Promise<void> {
    const {
      requestId,
      paperId,
      threadId,
      profile,
      messages,
      fallbackImages = [],
      extractHiddenOcr = false,
      followUpSeed,
      traceMeta,
      controller,
      emit
    } = params
    emit({
      requestId,
      threadId,
      type: 'start',
      modelUsed: `${profile.name} (${profile.modelId})`
    })

    let accumulated = ''
    let emittedVisibleLen = 0
    try {
      const runStream = (msgs: OpenAIChatMessage[], stream = true) =>
        streamOpenAIChat({
          profile,
          messages: msgs,
          stream,
          signal: controller.signal,
          onDelta: (delta) => {
            accumulated += delta
            if (extractHiddenOcr) {
              const visibleSoFar = extractVisibleStreamingPrefix(accumulated)
              if (visibleSoFar.length > emittedVisibleLen) {
                const visibleDelta = visibleSoFar.slice(emittedVisibleLen)
                emittedVisibleLen = visibleSoFar.length
                emit({ requestId, threadId, type: 'delta', delta: visibleDelta })
              }
            } else {
              emit({ requestId, threadId, type: 'delta', delta })
            }
          }
        })

      let finalText: string
      try {
        finalText = await runStream(messages, true)
      } catch (firstErr) {
        // Strict vision-only gateways may inspect only the last user turn for image_url
        const lastMsg = messages[messages.length - 1]
        if (
          firstErr instanceof ImageUrlRequiredError &&
          fallbackImages.length > 0 &&
          lastMsg &&
          lastMsg.role === 'user' &&
          typeof lastMsg.content === 'string' &&
          accumulated.length === 0
        ) {
          const retryMessages: OpenAIChatMessage[] = [
            ...messages.slice(0, -1),
            { role: 'user', content: this.buildUserContent(lastMsg.content, fallbackImages) }
          ]
          finalText = await runStream(retryMessages, true)
        } else if (
          firstErr instanceof HttpStatusError &&
          firstErr.status >= 500 &&
          accumulated.length === 0
        ) {
          // Some OpenAI-compatible vision gateways fail with HTTP 500 on `detail: "high"` or streaming;
          // retry once using the minimal non-streaming payload verified by connection testing.
          finalText = await runStream(this.stripImageDetail(messages), false)
        } else {
          throw firstErr
        }
      }

      const rawText = finalText || accumulated
      let textToSave = rawText
      let extractedOcrText: string | null = null
      if (extractHiddenOcr) {
        const parsed = parseHiddenOcrTranscript(rawText)
        if (parsed.ocrText) {
          extractedOcrText = parsed.ocrText
          this.db.updateThread(threadId, { ocrText: parsed.ocrText })
        }
        // Fallback if a vision model mistakenly wrapped its entire reply inside <ocr_transcript>
        textToSave = parsed.visible.trim() ? parsed.visible : (parsed.ocrText ?? '')
      }
      // Strip any accidental inline `## 推荐追问` emitted by the main model; follow-ups are generated in isolation
      textToSave = stripTrailingFollowUpSection(textToSave)

      if (traceMeta) {
        this.traceLogger?.append({
          kind: traceMeta.kind,
          threadId,
          paperId,
          pageNumber: traceMeta.pageNumber,
          modelId: profile.modelId,
          selectedText: traceMeta.selectedText,
          quotedExcerpt: traceMeta.quotedExcerpt,
          userQuestion: traceMeta.userQuestion,
          contextStats: traceMeta.contextStats,
          promptMessages: sanitizeMessagesForTrace(messages),
          outputPreview: textToSave
        })
      }

      if (textToSave.trim()) {
        const saved = this.db.createMessage({
          paperId,
          threadId,
          role: 'assistant',
          content: textToSave,
          modelUsed: `${profile.name} (${profile.modelId})`
        })
        emit({
          requestId,
          threadId,
          messageId: saved.id,
          type: 'done',
          content: saved.content,
          modelUsed: saved.modelUsed ?? undefined
        })

        // Prune & enqueue background follow-ups only when the feature switch is enabled
        const latestSettings = this.db.getAppSettings()
        const retentionCount = latestSettings.followUpRetentionCount
        if (latestSettings.followUpSuggestionsEnabled && retentionCount > 0) {
          const pruned = this.db.pruneOldFollowUpsInThread(threadId, retentionCount)
          for (const oldMsg of pruned) {
            emit({
              requestId,
              threadId,
              messageId: oldMsg.id,
              type: 'message_updated',
              content: oldMsg.content
            })
          }

          // Enqueue physically isolated pure-text follow-up generation (serial background queue, never blocks UI)
          if (followUpSeed) {
            const selectedExcerpt =
              followUpSeed.mode === 'initial'
                ? (extractedOcrText || followUpSeed.selectedExcerpt || '').trim().slice(0, 1500)
                : undefined
            this.enqueueFollowUpGeneration({
              requestId,
              threadId,
              messageId: saved.id,
              profile,
              input: {
                ...followUpSeed,
                selectedExcerpt,
                assistantReply: saved.content
              },
              emit
            })
          }
        }

        // Option A: Auto-compile, sandbox-run & self-heal standalone Python/PyTorch scripts in background
        if (
          this.dataRoot &&
          latestSettings.autoVerifyPythonCode &&
          latestSettings.pythonPath.trim()
        ) {
          const runnableCodes = extractPythonCodeBlocks(saved.content)
            .map((b) => b.code)
            .filter((code) => isRunnablePythonScript(code))
          if (runnableCodes.length > 0) {
            this.enqueuePythonAutoVerify({
              requestId,
              threadId,
              messageId: saved.id,
              profile,
              codes: runnableCodes,
              emit
            })
          }
        }
      } else {
        emit({
          requestId,
          threadId,
          type: 'error',
          error: '模型返回了空内容，请检查模型配置或重试。'
        })
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (accumulated.trim()) {
          let visiblePartial = accumulated
          if (extractHiddenOcr) {
            const parsed = parseHiddenOcrTranscript(accumulated)
            if (parsed.ocrText) {
              this.db.updateThread(threadId, { ocrText: parsed.ocrText })
            }
            visiblePartial = parsed.visible.trim() ? parsed.visible : (parsed.ocrText ?? '')
          }
          if (visiblePartial.trim()) {
            const saved = this.db.createMessage({
              paperId,
              threadId,
              role: 'assistant',
              content: `${visiblePartial}\n\n*(已手动停止生成)*`,
              modelUsed: `${profile.name} (${profile.modelId})`
            })
            emit({
              requestId,
              threadId,
              messageId: saved.id,
              type: 'done',
              content: saved.content,
              modelUsed: saved.modelUsed ?? undefined
            })
          } else {
            emit({ requestId, threadId, type: 'done', content: '' })
          }
        } else {
          emit({ requestId, threadId, type: 'done', content: '' })
        }
      } else {
        emit({
          requestId,
          threadId,
          type: 'error',
          error: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      this.activeControllers.delete(requestId)
    }
  }
}
