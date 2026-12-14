import fs from 'fs'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StreamEvent } from '../src/shared/types'
import { PaperLensDatabase } from '../src/main/db/database'
import { PaperImporter } from '../src/main/services/paper-importer'
import { BreakdownOrchestrator } from '../src/main/services/breakdown-orchestrator'
import { PromptTraceLogger } from '../src/main/services/prompt-trace-logger'
import * as llmClient from '../src/main/services/llm-client'

const tmpDir = path.resolve(process.cwd(), '.app-data', 'test-orchestrator-tmp')

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

beforeEach(() => {
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  fs.mkdirSync(tmpDir, { recursive: true })
})

afterEach(() => {
  vi.restoreAllMocks()
  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

async function createFixture(options?: { enableFollowUpGenerator?: boolean }) {
  const db = new PaperLensDatabase(path.join(tmpDir, 'orch.db'))
  await db.init()
  if (!options?.enableFollowUpGenerator) {
    // Isolate legacy routing tests from background follow-up generator calls
    db.saveAppSettings({ followUpSuggestionsEnabled: false })
  }
  const importer = new PaperImporter(db, tmpDir)
  const orchestrator = new BreakdownOrchestrator(db, importer)

  const textModel = db.saveModelProfile({
    name: 'GLM-5.3',
    baseUrl: 'https://api.example/v1',
    apiKey: 'k-text',
    modelId: 'GLM-5.3',
    supportsVision: false,
    isDefaultText: true,
    isDefaultVision: false
  })
  const visionOld = db.saveModelProfile({
    name: 'SenseNova-U1.6',
    baseUrl: 'https://api.example/v1',
    apiKey: 'k-v1',
    modelId: 'SenseNova-U1.6',
    supportsVision: true,
    isDefaultText: false,
    isDefaultVision: true
  })
  const paper = db.createPaper({
    title: 'Test Paper',
    sourceType: 'local',
    filePath: 'source.pdf'
  })
  const imagePath = importer.saveSnipImage(paper.id, TINY_PNG)

  return { db, importer, orchestrator, textModel, visionOld, paper, imagePath }
}

function waitForTerminalEvent(
  run: (emit: (ev: StreamEvent) => void) => Promise<unknown>
): Promise<StreamEvent[]> {
  return new Promise((resolve, reject) => {
    const events: StreamEvent[] = []
    const emit = (ev: StreamEvent) => {
      events.push(ev)
      if (ev.type === 'done' || ev.type === 'error') {
        resolve(events)
      }
    }
    void run(emit).catch(reject)
  })
}

describe('BreakdownOrchestrator model routing and vision-to-text handoff', () => {
  it('extracts hidden OCR on initial breakdown and hands off follow-ups to default text model even when thread.modelProfileId was set to vision model', async () => {
    const { db, orchestrator, textModel, visionOld, paper, imagePath } = await createFixture()
    db.saveAppSettings({ visionHandoffToText: true })

    // Simulate an existing thread that had visionOld.id pinned in DB (legacy behavior)
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 3,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.2 }],
      contentKind: 'formula',
      depthMode: 'technical',
      modelProfileId: visionOld.id
    })

    const calls: Array<{ modelId: string; messages: llmClient.OpenAIChatMessage[] }> = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      calls.push({ modelId: opts.profile.modelId, messages: opts.messages })
      if (calls.length === 1) {
        const reply =
          '## 1. 核心直觉\n这是注意力缩放公式。\n\n<ocr_transcript>\n$$\\text{Attn}(Q,K,V)=\\text{softmax}(QK^T/\\sqrt{d_k})V$$\n</ocr_transcript>'
        opts.onDelta(reply)
        return reply
      }
      const followReply = '除以 $\\sqrt{d_k}$ 防止点积方差过大。'
      opts.onDelta(followReply)
      return followReply
    })

    // 1. First breakdown runs with vision model and hides <ocr_transcript>
    const firstEvents = await waitForTerminalEvent((emit) =>
      orchestrator.runBreakdown({ threadId: thread.id }, emit)
    )
    expect(calls[0].modelId).toBe(visionOld.modelId)
    expect(Array.isArray(calls[0].messages[1].content)).toBe(true)

    const emittedVisible = firstEvents
      .filter((e) => e.type === 'delta')
      .map((e) => e.delta ?? '')
      .join('')
    expect(emittedVisible).not.toContain('ocr_transcript')
    expect(db.getThread(thread.id)?.ocrText).toContain('\\text{Attn}(Q,K,V)')

    // 2. Follow-up must automatically switch to default text model WITHOUT image_url
    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '为什么要除以根号 d_k？' }, emit)
    )
    expect(calls).toHaveLength(2)
    expect(calls[1].modelId).toBe(textModel.modelId)
    expect(typeof calls[1].messages[1].content).toBe('string')
    expect(String(calls[1].messages[1].content)).toContain('\\text{Attn}(Q,K,V)')
    expect(JSON.stringify(calls[1].messages)).not.toContain('image_url')

    db.close()
  })

  it('keeps using vision model with image_url on follow-ups when visionHandoffToText is disabled', async () => {
    const { db, orchestrator, visionOld, paper, imagePath } = await createFixture()
    db.saveAppSettings({ visionHandoffToText: false })

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 2,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.2 }],
      contentKind: 'figure',
      depthMode: 'technical'
    })
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '首次图像解释',
      modelUsed: 'SenseNova-U1.6'
    })

    const calls: Array<{ modelId: string; messages: llmClient.OpenAIChatMessage[] }> = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      calls.push({ modelId: opts.profile.modelId, messages: opts.messages })
      opts.onDelta('继续看图回答')
      return '继续看图回答'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '箭头方向是什么？' }, emit)
    )
    expect(calls[0].modelId).toBe(visionOld.modelId)
    expect(JSON.stringify(calls[0].messages)).toContain('image_url')

    db.close()
  })

  it('follows updated global default vision model dynamically when thread.modelProfileId is null', async () => {
    const { db, orchestrator, paper, imagePath } = await createFixture()

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 6,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.2 }],
      contentKind: 'figure',
      depthMode: 'technical',
      modelProfileId: null
    })

    // User switches global default vision model to deepseek-v4-pro before breakdown/retry
    db.saveModelProfile({
      name: 'deepseek-v4-pro',
      baseUrl: 'https://api.example/v1',
      apiKey: 'k-v2',
      modelId: 'deepseek-v4-pro',
      supportsVision: true,
      isDefaultText: false,
      isDefaultVision: true
    })

    let usedModel = ''
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      usedModel = opts.profile.modelId
      opts.onDelta('使用新默认视觉模型拆解')
      return '使用新默认视觉模型拆解'
    })

    await waitForTerminalEvent((emit) => orchestrator.runBreakdown({ threadId: thread.id }, emit))
    expect(usedModel).toBe('deepseek-v4-pro')

    db.close()
  })

  it('falls back to saving ocrText as visible content if a vision model wraps its entire reply in <ocr_transcript>', async () => {
    const { db, orchestrator, paper, imagePath } = await createFixture()
    db.saveAppSettings({ visionHandoffToText: true })

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 6,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.2 }],
      contentKind: 'table',
      depthMode: 'technical'
    })

    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      const onlyTag = '<ocr_transcript>\n| A | B |\n|---|---|\n| 1 | 2 |\n</ocr_transcript>'
      opts.onDelta(onlyTag)
      return onlyTag
    })

    const events = await waitForTerminalEvent((emit) =>
      orchestrator.runBreakdown({ threadId: thread.id }, emit)
    )
    const doneEvent = events.find((e) => e.type === 'done')
    expect(doneEvent).toBeDefined()
    expect(doneEvent?.content).toContain('| A | B |')
    expect(db.listThreadMessages(thread.id)).toHaveLength(1)
    expect(db.getThread(thread.id)?.ocrText).toContain('| A | B |')

    db.close()
  })

  it('attaches newly added cross-page text reference directly to the next follow-up turn while preserving text handoff', async () => {
    const { db, orchestrator, paper, imagePath, textModel } = await createFixture()
    db.saveAppSettings({ visionHandoffToText: true })

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 3,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.2 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })
    db.updateThread(thread.id, { ocrText: 'L = ||x - y||^2' })
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '这是公式 1 的初次拆解。'
    })

    // User jumps to Page 8 and appends a cross-page text reference
    db.createThreadAttachment({
      threadId: thread.id,
      paperId: paper.id,
      pageNumber: 8,
      selectionType: 'text',
      selectedText: 'In Table 2, removing the L2 term drops success rate from 84% to 61%.',
      rects: [{ x: 0.1, y: 0.2, w: 0.6, h: 0.05 }]
    })

    const calls: Array<{ modelId: string; messages: llmClient.OpenAIChatMessage[] }> = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      calls.push({ modelId: opts.profile.modelId, messages: opts.messages })
      opts.onDelta('结合第 8 页 Table 2 数据分析完毕')
      return '结合第 8 页 Table 2 数据分析完毕'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '结合刚引用的消融结果怎么看？' }, emit)
    )

    expect(calls).toHaveLength(1)
    // Pure text cross-page reference still uses default text model under visionHandoffToText
    expect(calls[0].modelId).toBe(textModel.modelId)
    const lastUserMsg = calls[0].messages[calls[0].messages.length - 1]
    expect(lastUserMsg.role).toBe('user')
    expect(typeof lastUserMsg.content).toBe('string')
    expect(String(lastUserMsg.content)).toContain('第 8 页')
    expect(String(lastUserMsg.content)).toContain('Table 2')
    expect(String(lastUserMsg.content)).toContain('结合刚引用的消融结果怎么看？')

    db.close()
  })

  it('attaches newly added cross-page region image directly to the next follow-up user turn and routes to vision model', async () => {
    const { db, orchestrator, paper, imagePath, visionOld } = await createFixture()
    db.saveAppSettings({ visionHandoffToText: true })

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 2,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.2 }],
      contentKind: 'figure',
      depthMode: 'technical'
    })
    db.updateThread(thread.id, { ocrText: 'Figure 1 overview' })
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content: '图 1 拆解完成。'
    })

    // User jumps to Page 9 and appends a cross-page screenshot
    db.createThreadAttachment({
      threadId: thread.id,
      paperId: paper.id,
      pageNumber: 9,
      selectionType: 'region',
      selectedText: '',
      imagePath,
      rects: [{ x: 0.2, y: 0.2, w: 0.4, h: 0.3 }]
    })

    const calls: Array<{ modelId: string; messages: llmClient.OpenAIChatMessage[] }> = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      calls.push({ modelId: opts.profile.modelId, messages: opts.messages })
      opts.onDelta('已看到第 9 页新截图')
      return '已看到第 9 页新截图'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '对比这张新图和图 1' }, emit)
    )

    expect(calls[0].modelId).toBe(visionOld.modelId)
    const lastUserMsg = calls[0].messages[calls[0].messages.length - 1]
    expect(lastUserMsg.role).toBe('user')
    expect(Array.isArray(lastUserMsg.content)).toBe(true)
    const serializedLast = JSON.stringify(lastUserMsg.content)
    expect(serializedLast).toContain('image_url')
    expect(serializedLast).toContain('第 9 页')
    expect(serializedLast).toContain('对比这张新图和图 1')

    db.close()
  })

  it('keeps strict alternating user/assistant turns in full-paper chat when cross-page references are attached across turns', async () => {
    const { db, orchestrator, paper } = await createFixture()

    const chatThread = db.createThread({
      paperId: paper.id,
      pageNumber: 0,
      selectionType: 'chat',
      selectedText: '',
      rects: [],
      contentKind: 'concept',
      depthMode: 'technical',
      title: '全文对话'
    })
    // Turn 1 history
    db.createMessage({
      paperId: paper.id,
      threadId: chatThread.id,
      role: 'user',
      content: '先总结一下核心方法'
    })
    db.createMessage({
      paperId: paper.id,
      threadId: chatThread.id,
      role: 'assistant',
      content: '核心方法是构建可组合 3D 价值图。'
    })

    // Append cross-page text reference before Turn 2
    db.createThreadAttachment({
      threadId: chatThread.id,
      paperId: paper.id,
      pageNumber: 5,
      selectionType: 'text',
      selectedText: 'Eq. (4) defines the affordance score map A(p).',
      rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.05 }]
    })

    const calls: Array<{ messages: llmClient.OpenAIChatMessage[] }> = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      calls.push({ messages: opts.messages })
      opts.onDelta('Eq. (4) 解释完成')
      return 'Eq. (4) 解释完成'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: chatThread.id, question: '详细解释这里' }, emit)
    )

    const msgs = calls[0].messages
    // Verify strictly NO consecutive user messages
    for (let i = 1; i < msgs.length; i++) {
      expect(!(msgs[i - 1].role === 'user' && msgs[i].role === 'user')).toBe(true)
    }
    const lastMsg = msgs[msgs.length - 1]
    expect(lastMsg.role).toBe('user')
    expect(String(lastMsg.content)).toContain('Eq. (4)')
    expect(String(lastMsg.content)).toContain('第 5 页')

    db.close()
  })

  it('avoids duplicating context blocks on breakdown follow-ups and uses focused context for quoted full-paper follow-ups', async () => {
    const { db, orchestrator, paper, imagePath } = await createFixture()

    // Seed a long multi-page paper so full context would be huge
    db.savePaperPages(
      paper.id,
      Array.from({ length: 10 }, (_, idx) => ({
        pageNumber: idx + 1,
        rawText:
          idx === 6
            ? 'Page 7 detail: The temperature coefficient tau = 0.07 controls softmax sharpness in Eq. (9).'
            : `Page ${idx + 1} generic discussion: ` + 'background context narrative '.repeat(90),
        blocks: []
      }))
    )

    // 1. Breakdown thread follow-up must NOT repeat context twice or replay the 4-section command
    const regionThread = db.createThread({
      paperId: paper.id,
      pageNumber: 7,
      selectionType: 'region',
      selectedText: 'tau = 0.07',
      imagePath,
      rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.1 }],
      contentKind: 'formula',
      depthMode: 'technical'
    })
    db.updateThread(regionThread.id, { ocrText: 'tau = 0.07' })
    db.createMessage({
      paperId: paper.id,
      threadId: regionThread.id,
      role: 'assistant',
      content: '温度系数 tau 控制分布尖锐度。'
    })

    const captured: llmClient.OpenAIChatMessage[][] = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      captured.push(opts.messages)
      opts.onDelta('聚焦回答')
      return '聚焦回答'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: regionThread.id, question: 'tau 太大有什么后果？' }, emit)
    )

    const regionSerialized = JSON.stringify(captured[0])
    expect(regionSerialized.match(/【论文标题】/g)?.length ?? 0).toBe(1)
    expect(regionSerialized).not.toContain('按 4 个精炼章节给出简洁直白的技术拆解')

    // 2. Full-paper chat follow-up with quotedExcerpt uses tight focused context instead of whole-paper dump
    const chatThread = db.createThread({
      paperId: paper.id,
      pageNumber: 0,
      selectionType: 'chat',
      selectedText: '',
      rects: [],
      contentKind: 'concept',
      depthMode: 'technical',
      title: '全文对话'
    })
    db.createMessage({
      paperId: paper.id,
      threadId: chatThread.id,
      role: 'user',
      content: '总结全文'
    })
    db.createMessage({
      paperId: paper.id,
      threadId: chatThread.id,
      role: 'assistant',
      content: '本文提出温度缩放对比损失，其中 tau = 0.07。'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp(
        {
          threadId: chatThread.id,
          question: '为什么选 0.07 而不是 1.0？',
          quotedExcerpt: '其中 tau = 0.07'
        },
        emit
      )
    )

    const chatSystem = String(captured[1][0].content)
    expect(chatSystem).toContain('严格聚焦本次追问')
    expect(chatSystem).toContain('tau = 0.07')
    // Must NOT dump all 10 pages (~25,000+ chars) into system prompt
    expect(chatSystem.length).toBeLessThan(8000)

    db.close()
  })

  it('generates physically isolated follow-ups serially using the same model, prunes beyond retention limit, and frees tasks cleanly', async () => {
    const { db, orchestrator, textModel, paper } = await createFixture({
      enableFollowUpGenerator: true
    })
    // Default global macro is 3
    expect(db.getAppSettings().followUpRetentionCount).toBe(3)

    db.updatePaper(paper.id, {
      abstract: 'SECRET_ABSTRACT_FRICTION_AND_FEWSHOT_NEVER_LEAK'
    })

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 2,
      selectionType: 'text',
      selectedText: '动作提议模块 Dr 输入特征 fp 与随机噪声 z 输出夹爪朝向。',
      rects: [{ x: 0.1, y: 0.1, w: 0.5, h: 0.1 }],
      contentKind: 'concept',
      depthMode: 'technical',
      modelProfileId: textModel.id
    })

    const followUpPrompts: string[] = []
    const followUpModelIds: string[] = []
    let followUpSeq = 0

    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      const sys = String(opts.messages[0]?.content ?? '')
      if (sys.includes('推荐继续追问')) {
        followUpSeq++
        followUpModelIds.push(opts.profile.modelId)
        followUpPrompts.push(JSON.stringify(opts.messages))
        await new Promise((r) => setTimeout(r, 15))
        return JSON.stringify([`紧扣本轮第${followUpSeq}条追问A？`, `紧扣本轮第${followUpSeq}条追问B？`])
      }
      const reply =
        '## 1. 核心直觉\n利用噪声 z 生成多峰朝向。\n\n## 2. 关键技术拆解\n单层 MLP 映射。\n\n## 3. 全文关联与局限\nSECRET_SECTION3_SAPIEN_EVALUATION'
      opts.onDelta(reply)
      return reply
    })

    const allEvents: StreamEvent[] = []
    const collectEmit = (ev: StreamEvent) => {
      allEvents.push(ev)
    }

    const waitDone = (run: (emit: (ev: StreamEvent) => void) => Promise<unknown>) =>
      new Promise<void>((resolve, reject) => {
        const emit = (ev: StreamEvent) => {
          collectEmit(ev)
          if (ev.type === 'done' || ev.type === 'error') resolve()
        }
        void run(emit).catch(reject)
      })

    // Turn 1 (initial) + Turns 2, 3, 4 (follow-ups) -> 4 assistant messages total
    await waitDone((emit) => orchestrator.runBreakdown({ threadId: thread.id }, emit))
    await waitDone((emit) => orchestrator.runFollowUp({ threadId: thread.id, question: '追问2：z 的维度？' }, emit))
    await waitDone((emit) => orchestrator.runFollowUp({ threadId: thread.id, question: '追问3：如何训练？' }, emit))
    await waitDone((emit) => orchestrator.runFollowUp({ threadId: thread.id, question: '追问4：推理采几次？' }, emit))

    // Wait for background serial queue to drain completely
    const deadline = Date.now() + 3000
    while (
      Date.now() < deadline &&
      (orchestrator.getFollowUpQueueStats().queued > 0 ||
        orchestrator.getFollowUpQueueStats().active > 0 ||
        followUpSeq < 4)
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }

    // All 4 turns ran without cancelling earlier ones, all used same model, and queue is completely freed
    expect(followUpSeq).toBe(4)
    expect(followUpModelIds.every((id) => id === textModel.modelId)).toBe(true)
    expect(orchestrator.getFollowUpQueueStats()).toEqual({ queued: 0, active: 0 })

    // Turn 1 isolated prompt must NOT contain abstract or Section 3
    expect(followUpPrompts[0]).not.toContain('SECRET_ABSTRACT_FRICTION_AND_FEWSHOT_NEVER_LEAK')
    expect(followUpPrompts[0]).not.toContain('SECRET_SECTION3_SAPIEN_EVALUATION')
    expect(followUpPrompts[0]).toContain('动作提议模块 Dr')

    // Turn 2+ isolated prompts must NOT contain Turn-1 original selectedText or abstract
    expect(followUpPrompts[1]).not.toContain('动作提议模块 Dr 输入特征 fp 与随机噪声 z 输出夹爪朝向')
    expect(followUpPrompts[1]).not.toContain('SECRET_ABSTRACT_FRICTION_AND_FEWSHOT_NEVER_LEAK')
    expect(followUpPrompts[1]).toContain('追问2：z 的维度？')

    // SQLite must strictly retain follow-ups ONLY on the latest 3 assistant messages (1st pruned)
    const assistantMsgs = db.listThreadMessages(thread.id).filter((m) => m.role === 'assistant')
    expect(assistantMsgs).toHaveLength(4)
    expect(assistantMsgs[0].content).not.toContain('## 推荐追问')
    expect(assistantMsgs[1].content).toContain('## 推荐追问')
    expect(assistantMsgs[2].content).toContain('## 推荐追问')
    expect(assistantMsgs[3].content).toContain('## 推荐追问')

    // Lowering global followUpRetentionCount to 1 immediately prunes older assistant messages in SQLite
    db.saveAppSettings({ followUpRetentionCount: 1 })
    const afterPrune = db.listThreadMessages(thread.id).filter((m) => m.role === 'assistant')
    expect(afterPrune[1].content).not.toContain('## 推荐追问')
    expect(afterPrune[2].content).not.toContain('## 推荐追问')
    expect(afterPrune[3].content).toContain('## 推荐追问')

    expect(allEvents.some((e) => e.type === 'message_updated')).toBe(true)

    db.close()
  })

  it('strongly prioritizes selected text in follow-up system & final user prompts while stripping abstract and old follow-up chips', async () => {
    const { db, orchestrator, textModel, paper } = await createFixture()

    db.updatePaper(paper.id, {
      abstract: 'WHOLE_PAPER_ABSTRACT_NOISE_SHOULD_NOT_APPEAR_IN_FOLLOWUP',
      notations: [
        { symbol: 'd_k', meaning: 'Key vector dimension' },
        { symbol: 'Z_unrelated', meaning: 'Noise symbol from appendix' }
      ]
    })
    db.savePaperPages(paper.id, [
      {
        pageNumber: 3,
        rawText:
          'Unrelated intro paragraph. ' +
          'padding sentence '.repeat(35) +
          'We scale the dot products by 1 / sqrt(d_k) to stabilize softmax gradients. ' +
          'trailing narrative '.repeat(35),
        blocks: []
      }
    ])

    const selected = 'We scale the dot products by 1 / sqrt(d_k) to stabilize softmax gradients.'
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 3,
      selectionType: 'text',
      selectedText: selected,
      rects: [{ x: 0.1, y: 0.2, w: 0.6, h: 0.05 }],
      contentKind: 'formula',
      depthMode: 'technical',
      modelProfileId: textModel.id
    })

    // Seed earlier assistant turn containing an old "## 推荐追问" block
    db.createMessage({
      paperId: paper.id,
      threadId: thread.id,
      role: 'assistant',
      content:
        '## 1. 核心直觉\n除以根号 d_k 保持方差为 1。\n\n## 推荐追问\n- OLD_UNCLICKED_SUGGESTION_NOISE'
    })

    let capturedMessages: llmClient.OpenAIChatMessage[] = []
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      capturedMessages = opts.messages
      opts.onDelta('直接针对选中公式的解释。')
      return '直接针对选中公式的解释。'
    })

    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '这里的方差具体怎么推导？' }, emit)
    )

    const systemMsg = String(capturedMessages[0].content)
    const lastUserMsg = String(capturedMessages[capturedMessages.length - 1].content)
    const serialized = JSON.stringify(capturedMessages)

    // System prompt elevates selected text as primary anchor BEFORE low-weight context
    expect(systemMsg).toContain('【第一核心锚点（最高权重）——')
    expect(systemMsg).toContain(selected)
    expect(systemMsg.indexOf('【第一核心锚点（最高权重）——')).toBeLessThan(
      systemMsg.indexOf('【低权重局部核对参考（')
    )
    // Whole-paper abstract, unrelated notation, and old "## 推荐追问" chips are stripped
    expect(serialized).not.toContain('WHOLE_PAPER_ABSTRACT_NOISE_SHOULD_NOT_APPEAR_IN_FOLLOWUP')
    expect(serialized).not.toContain('Z_unrelated')
    expect(serialized).not.toContain('OLD_UNCLICKED_SUGGESTION_NOISE')
    expect(systemMsg).toContain('d_k')

    // Final user turn directly re-anchors the selected text right next to the user's question
    expect(lastUserMsg).toContain('【当前聚焦的选中内容')
    expect(lastUserMsg).toContain(selected)
    expect(lastUserMsg).toContain('这里的方差具体怎么推导？')

    db.close()
  })

  it('records bounded prompt trace logs for breakdown & recommended_followups without leaking base64 images or abstract', async () => {
    const { db, importer, textModel, paper } = await createFixture({
      enableFollowUpGenerator: true
    })
    const traceFile = path.join(tmpDir, 'logs', 'prompt-trace.jsonl')
    const traceLogger = new PromptTraceLogger(traceFile, { maxEntries: 5, includeContent: true })
    const orchestrator = new BreakdownOrchestrator(db, importer, traceLogger)

    db.updatePaper(paper.id, {
      abstract: 'ABSTRACT_ON_POLICY_SAPIEN_SHOULD_NOT_APPEAR'
    })
    db.savePaperPages(paper.id, [
      {
        pageNumber: 1,
        rawText:
          '摘要 本论文使用在线数据采样策略在 SAPIEN 中训练。 ' +
          '1. 引言 我们人类在日常生活中与周围大量的物体进行交互，例如拉把手开抽屉、按按钮启动微波炉。 ' +
          '图 1. 可操作性得分与成功概率。',
        blocks: []
      }
    ])

    const selected = '我们人类在日常生活中与周围大量的物体进行交互，例如拉把手开抽屉、按按钮启动微波炉。'
    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 1,
      selectionType: 'text',
      selectedText: selected,
      rects: [{ x: 0.1, y: 0.3, w: 0.4, h: 0.08 }],
      contentKind: 'concept',
      depthMode: 'technical',
      modelProfileId: textModel.id
    })

    let followUpDone = false
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      const sys = String(opts.messages[0]?.content ?? '')
      if (sys.includes('推荐继续追问')) {
        followUpDone = true
        return JSON.stringify(['拉把手和按按钮在交互方式上有什么本质区别？', '为什么人类能直觉判断交互发生的位置？'])
      }
      const reply = '## 1. 核心直觉\n选区说明人类具备直觉交互理解能力。\n\n## 2. 关键技术拆解\n- 拉把手、推门、拨开关分别对应不同交互动作。\n\n## 3. 全文关联与局限\n引出后续交互感知问题。'
      opts.onDelta(reply)
      return reply
    })

    await waitForTerminalEvent((emit) => orchestrator.runBreakdown({ threadId: thread.id }, emit))

    const deadline = Date.now() + 2000
    while (
      Date.now() < deadline &&
      (!followUpDone ||
        orchestrator.getFollowUpQueueStats().queued > 0 ||
        orchestrator.getFollowUpQueueStats().active > 0)
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }

    const traces = traceLogger.readRecent(10)
    expect(traces.map((t) => t.kind)).toEqual(['breakdown', 'recommended_followups'])
    expect(traces[0].contextStats?.surroundingMatched).toBe(true)
    expect(traces[0].contextStats?.abstractLen).toBe(0)
    expect(JSON.stringify(traces[0])).not.toContain('ABSTRACT_ON_POLICY_SAPIEN_SHOULD_NOT_APPEAR')
    expect(JSON.stringify(traces[0])).not.toContain('SAPIEN')
    expect(traces[1].parsedFollowUps).toEqual([
      '拉把手和按按钮在交互方式上有什么本质区别？',
      '为什么人类能直觉判断交互发生的位置？'
    ])

    // Ring buffer strictly caps entry count
    for (let i = 0; i < 8; i++) {
      traceLogger.append({
        kind: 'followup',
        threadId: thread.id,
        modelId: 'test',
        promptMessages: [{ role: 'user', text: `entry-${i}` }]
      })
    }
    expect(traceLogger.readRecent(20)).toHaveLength(5)
    expect(traceLogger.readRecent(20)[4].promptMessages?.[0]?.text).toBe('entry-7')

    db.close()
  })

  it('defaults followUpSuggestionsEnabled to true, preserves history and retention count when toggled OFF, and migrates legacy retention=0', async () => {
    const { db, orchestrator, textModel, paper } = await createFixture({
      enableFollowUpGenerator: true
    })

    // Default state: enabled=true, retention=3
    expect(db.getAppSettings().followUpSuggestionsEnabled).toBe(true)
    expect(db.getAppSettings().followUpRetentionCount).toBe(3)

    // Set custom retention count to 5
    db.saveAppSettings({ followUpRetentionCount: 5 })
    expect(db.getAppSettings().followUpRetentionCount).toBe(5)

    const thread = db.createThread({
      paperId: paper.id,
      pageNumber: 1,
      selectionType: 'text',
      selectedText: '缩放点积注意力除以根号 d_k。',
      rects: [{ x: 0.1, y: 0.1, w: 0.4, h: 0.05 }],
      contentKind: 'formula',
      depthMode: 'technical',
      modelProfileId: textModel.id
    })

    let followUpCalls = 0
    vi.spyOn(llmClient, 'streamOpenAIChat').mockImplementation(async (opts) => {
      const sys = String(opts.messages[0]?.content ?? '')
      if (sys.includes('推荐继续追问')) {
        followUpCalls++
        return JSON.stringify(['为什么除以根号 d_k？'])
      }
      const reply = '## 1. 核心直觉\n控制方差。'
      opts.onDelta(reply)
      return reply
    })

    // Turn 1 with switch ON -> generates follow-ups
    await waitForTerminalEvent((emit) => orchestrator.runBreakdown({ threadId: thread.id }, emit))
    const deadline1 = Date.now() + 2000
    while (
      Date.now() < deadline1 &&
      (followUpCalls < 1 ||
        orchestrator.getFollowUpQueueStats().active > 0 ||
        orchestrator.getFollowUpQueueStats().queued > 0)
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(followUpCalls).toBe(1)
    expect(db.listThreadMessages(thread.id)[0].content).toContain('## 推荐追问')

    // Turn switch OFF -> preserves retention count (5) AND preserves existing historical follow-ups in SQLite
    db.saveAppSettings({ followUpSuggestionsEnabled: false })
    orchestrator.abortAllFollowUpTasks()
    expect(db.getAppSettings().followUpSuggestionsEnabled).toBe(false)
    expect(db.getAppSettings().followUpRetentionCount).toBe(5)
    expect(db.listThreadMessages(thread.id)[0].content).toContain('## 推荐追问')

    // Turn 2 while OFF -> must NOT trigger background follow-up generator
    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '维度多大时最明显？' }, emit)
    )
    await new Promise((r) => setTimeout(r, 60))
    expect(followUpCalls).toBe(1)
    const msgsAfterOff = db.listThreadMessages(thread.id).filter((m) => m.role === 'assistant')
    expect(msgsAfterOff[0].content).toContain('## 推荐追问')
    expect(msgsAfterOff[1].content).not.toContain('## 推荐追问')

    // Turn switch back ON -> keeps retention=5 and resumes generating for new turns
    db.saveAppSettings({ followUpSuggestionsEnabled: true })
    expect(db.getAppSettings().followUpRetentionCount).toBe(5)
    await waitForTerminalEvent((emit) =>
      orchestrator.runFollowUp({ threadId: thread.id, question: '能给个数值例子吗？' }, emit)
    )
    const deadline2 = Date.now() + 2000
    while (
      Date.now() < deadline2 &&
      (followUpCalls < 2 ||
        orchestrator.getFollowUpQueueStats().active > 0 ||
        orchestrator.getFollowUpQueueStats().queued > 0)
    ) {
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(followUpCalls).toBe(2)
    db.close()

    // Legacy migration: DB with raw followUpRetentionCount='0' and no followUpSuggestionsEnabled key
    const legacyDbPath = path.join(tmpDir, 'legacy-zero.db')
    const legacyDb = new PaperLensDatabase(legacyDbPath)
    await legacyDb.init()
    ;(legacyDb as unknown as { execute: (sql: string, params?: unknown[]) => void }).execute(
      "INSERT INTO app_settings (key, value) VALUES ('followUpRetentionCount', '0') ON CONFLICT(key) DO UPDATE SET value = '0'"
    )
    expect(legacyDb.getAppSettings().followUpSuggestionsEnabled).toBe(false)
    expect(legacyDb.getAppSettings().followUpRetentionCount).toBe(3)
    legacyDb.close()
  })
})
