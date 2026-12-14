import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  appendFollowUpSection,
  buildFollowUpSystemPrompt,
  buildFullPaperChatSystemPrompt,
  buildGroundedFollowUpGeneratorMessages,
  buildInitialUserPrompt,
  buildSystemPrompt,
  extractFollowUpChips,
  parseGroundedFollowUpResponse
} from '../src/main/services/prompts/breakdown-prompts'
import { guessContentKind } from '../src/shared/content-kind'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkRehype from 'remark-rehype'
import rehypeKatex from 'rehype-katex'
import {
  extractVisibleStreamingPrefix,
  normalizeMathDelimiters,
  parseHiddenOcrTranscript,
  stripSection3ForFollowUpGenerator,
  stripTrailingFollowUpSection
} from '../src/shared/markdown-utils'

describe('extractFollowUpChips', () => {
  it('separates body markdown from suggested follow-up items', () => {
    const md = `## 1. 核心直觉
这里通过除以 $\\sqrt{d_k}$ 防止点积方差过大。

## 2. 技术逐层拆解
当 $q, k \\sim \\mathcal{N}(0, 1)$ 时，点积方差为 $d_k$。

## 推荐追问
- 为什么不直接用 LayerNorm 替代 $\\sqrt{d_k}$ 缩放？
- 给我一个 d_k=64 时 softmax 梯度消失的具体数值对比
- 多头注意力中每个头的 d_k 是如何分配的？`

    const { bodyMarkdown, followUps } = extractFollowUpChips(md)
    expect(bodyMarkdown).toContain('## 2. 技术逐层拆解')
    expect(bodyMarkdown).not.toContain('## 推荐追问')
    expect(followUps).toHaveLength(3)
    expect(followUps[0]).toContain('LayerNorm')
  })

  it('returns empty followUps when heading is absent', () => {
    const { bodyMarkdown, followUps } = extractFollowUpChips('Plain breakdown text')
    expect(bodyMarkdown).toBe('Plain breakdown text')
    expect(followUps).toEqual([])
  })
})

describe('hidden OCR transcript extraction', () => {
  it('hides partial opening tag prefixes during streaming without flickering', () => {
    expect(extractVisibleStreamingPrefix('核心公式推导如下')).toBe('核心公式推导如下')
    expect(extractVisibleStreamingPrefix('核心公式推导如下\n<')).toBe('核心公式推导如下\n')
    expect(extractVisibleStreamingPrefix('核心公式推导如下\n<ocr_trans')).toBe('核心公式推导如下\n')
    expect(
      extractVisibleStreamingPrefix('核心公式推导如下\n<ocr_transcript>\n$$E = mc^2$$')
    ).toBe('核心公式推导如下')
  })

  it('parses and strips hidden OCR transcript with LaTeX formulas', () => {
    const raw = `## 1. 核心直觉
这里展示了缩放点积注意力。

<ocr_transcript>
$$\\text{Attention}(Q, K, V) = \\text{softmax}\\left(\\frac{QK^T}{\\sqrt{d_k}}\\right)V$$
</ocr_transcript>`

    const { visible, ocrText } = parseHiddenOcrTranscript(raw)
    expect(visible).toBe('## 1. 核心直觉\n这里展示了缩放点积注意力。')
    expect(ocrText).toContain('\\text{Attention}(Q, K, V)')
    expect(visible).not.toContain('ocr_transcript')
  })

  it('handles unclosed OCR tag on truncation or abort', () => {
    const raw = '正文解释\n<ocr_transcript>\n$$x_t = \\sqrt{\\bar{\\alpha}_t} x_0$$'
    const { visible, ocrText } = parseHiddenOcrTranscript(raw)
    expect(visible).toBe('正文解释')
    expect(ocrText).toBe('$$x_t = \\sqrt{\\bar{\\alpha}_t} x_0$$')
  })

  it('returns null ocrText when tag is absent', () => {
    const { visible, ocrText } = parseHiddenOcrTranscript('只有普通正文')
    expect(visible).toBe('只有普通正文')
    expect(ocrText).toBeNull()
  })

  it('injects hidden OCR prompt only when enabled and embeds ocrText in follow-up anchor', () => {
    const withOcr = buildSystemPrompt('formula', 'technical', '', true)
    expect(withOcr).toContain('<ocr_transcript>')
    expect(withOcr).toContain('严禁只输出转录块')
    expect(buildSystemPrompt('formula', 'technical', '', false)).not.toContain('<ocr_transcript>')

    const anchor = buildInitialUserPrompt({
      pageNumber: 3,
      selectionType: 'region',
      selectedText: '',
      hasImage: false,
      ocrText: '$$L = \\| \\epsilon - \\epsilon_\\theta(x_t, t) \\|^2$$',
      context: {
        paperTitle: 'DDPM',
        paperAbstract: '',
        currentSection: '3.2',
        surroundingText: '',
        crossReferences: [],
        relevantNotations: []
      }
    })
    expect(anchor).toContain('视觉模型高精度 OCR / 公式与图表转录')
    expect(anchor).toContain('\\epsilon_\\theta(x_t, t)')
  })
})

function renderToHast(md: string, options?: { streaming?: boolean; fixCjkBoldFlanking?: boolean }) {
  const normalized = normalizeMathDelimiters(md, options)
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkRehype)
    .use(rehypeKatex, { strict: 'ignore' })
  return {
    normalized,
    hastJson: JSON.stringify(processor.runSync(processor.parse(normalized)))
  }
}

describe('normalizeMathDelimiters & KaTeX rendering robustness', () => {
  it('promotes single-line and inline-opener multiline $$ formulas to display math', () => {
    const singleLine = '$$p_\\theta(R\\mid f_p)=\\int p_\\theta(R\\mid f_p,z)\\,p(z)\\,\\mathrm{d}z$$'
    const sRes = renderToHast(singleLine)
    expect(sRes.hastJson).toContain('katex-display')
    expect(sRes.hastJson).not.toContain('katex-error')

    const multiOpen = '$$\\begin{aligned}\na &= b \\\\[4pt]\nc &= d\n\\end{aligned}$$'
    const mRes = renderToHast(multiOpen)
    expect(mRes.hastJson).toContain('katex-display')
    expect(mRes.hastJson).not.toContain('katex-error')
  })

  it('escapes | and \\| inside GFM table math without splitting table columns', () => {
    const md = `| 符号 | 含义 | 空间 |
|---|---|---|
| $R_{z|p}$ | 末端执行器朝向 | $SO(3)$ |
| $\\|r_\\theta(f_p) - R^\\star\\|^2$ | L2 损失 | $\\mathbb{R}$ |`
    const res = renderToHast(md)
    expect(res.hastJson).toContain('"katex"')
    expect(res.hastJson).not.toContain('katex-error')
    expect(res.hastJson).not.toContain('$R_{z')
    const tdCount = (res.hastJson.match(/"tagName":"td"/g) || []).length
    expect(tdCount).toBe(6)
  })

  it('guards unclosed streaming display and inline math without katex-error or italic corruption', () => {
    const unclosedDisplay = renderToHast('推导如下：\n$$\n\\mathcal{L} = \\sum_{i=1}^N \\frac{1}{2', {
      streaming: true
    })
    expect(unclosedDisplay.normalized).toContain('```math-streaming')
    expect(unclosedDisplay.hastJson).not.toContain('katex-error')

    const unclosedBracket = renderToHast('推导如下：\n\\[\n\\mathcal{L} = \\sum_{i=1}^N \\frac{1}{2', {
      streaming: true
    })
    expect(unclosedBracket.normalized).toContain('```math-streaming')
    expect(unclosedBracket.hastJson).not.toContain('katex-error')
    expect(unclosedBracket.hastJson).not.toContain('"tagName":"em"')

    const unclosedInline = renderToHast('给定接触点特征 \\(f_p = \\text{enc}_1(x_1', {
      streaming: true
    })
    expect(unclosedInline.hastJson).not.toContain('katex-error')
    expect(unclosedInline.hastJson).not.toContain('"tagName":"em"')

    const unclosedDollar = renderToHast('这里 $R_{z|p} = D_r(f_p', { streaming: true })
    expect(unclosedDollar.hastJson).not.toContain('katex-error')
    expect(unclosedDollar.hastJson).not.toContain('"tagName":"em"')
  })

  it('fixes CJK + math strong (**) flanking delimiters without breaking math superscripts', () => {
    const cases = [
      '但要注意：**$f_p$ 不是人工写下的这些文字，而是网络自动学习的一串数字。**它的每一维',
      '是**把难度精确地分配到了主干（表示）、$z$（多模态）、和任务分解（解耦）**这三处',
      '对**$z$**进行采样'
    ]
    for (const c of cases) {
      const res = renderToHast(c, { fixCjkBoldFlanking: true })
      expect(res.hastJson).toContain('"tagName":"strong"')
      expect(res.hastJson).toContain('"katex"')
      expect(res.hastJson).not.toContain('**')
    }

    // Export mode (fixCjkBoldFlanking omitted) must never insert \u200B
    expect(normalizeMathDelimiters('对**$z$**进行采样')).not.toContain('\u200B')

    // Math containing `**` inside `$...$` must remain untouched
    const mathStars = renderToHast('表达式 $a^{**} + b^{**}$ 合法', { fixCjkBoldFlanking: true })
    expect(mathStars.hastJson).toContain('"katex"')
    expect(mathStars.hastJson).not.toContain('katex-error')
  })

  it('protects fenced code blocks and inline code spans from math rewriting and wraps bare environments', () => {
    const md = [
      '行内正则 `\\(foo\\)` 和 `\\[bar\\]` 保持不变。',
      '',
      '```python',
      'pattern = r"\\(x\\) \\[y\\]"',
      '```',
      '',
      '\\begin{aligned}',
      'x &= 1 \\\\',
      'y &= 2',
      '\\end{aligned}'
    ].join('\n')

    const res = renderToHast(md)
    expect(res.normalized).toContain('`\\(foo\\)`')
    expect(res.normalized).toContain('`\\[bar\\]`')
    expect(res.normalized).toContain('pattern = r"\\(x\\) \\[y\\]"')
    expect(res.hastJson).toContain('katex-display')
    expect(res.hastJson).not.toContain('katex-error')
  })
})

describe('physically isolated follow-up generator helpers', () => {
  it('strips section 3 while preserving sections 1 and 2, and strips trailing follow-ups', () => {
    const breakdown = [
      '## 1. 核心直觉',
      '通过条件生成建模多模态动作朝向。',
      '',
      '## 2. 关键技术拆解',
      '- 输入特征 $f_p$ 与高斯噪声 $z$，经单隐层 MLP $D_r$ 输出 $R_{z|p}$。',
      '',
      '## 3. 全文关联与局限',
      '- 在全文 AdaAfford 框架中配合少样本交互与摩擦系数评估使用。',
      '',
      '## 推荐追问',
      '- Where2Act 基线如何标注？'
    ].join('\n')

    const strippedTrailing = stripTrailingFollowUpSection(breakdown)
    expect(strippedTrailing).toContain('## 3. 全文关联与局限')
    expect(strippedTrailing).not.toContain('Where2Act')

    const coreOnly = stripSection3ForFollowUpGenerator(breakdown)
    expect(coreOnly).toContain('## 1. 核心直觉')
    expect(coreOnly).toContain('## 2. 关键技术拆解')
    expect(coreOnly).not.toContain('## 3. 全文关联与局限')
    expect(coreOnly).not.toContain('AdaAfford')
    expect(coreOnly).not.toContain('摩擦系数')
  })

  it('builds strictly isolated prompts for initial vs multi-turn follow-up modes', () => {
    const initialMsgs = buildGroundedFollowUpGeneratorMessages({
      mode: 'initial',
      selectedExcerpt: '动作提议模块 Dr 接收 fp 和噪声 z 输出 3-DoF 朝向。',
      assistantReply:
        '## 1. 核心直觉\n用噪声实现多峰提议。\n\n## 2. 关键技术拆解\n单层 MLP。\n\n## 3. 全文关联与局限\n后续实验在 SAPIEN 评估摩擦系数。'
    })
    expect(initialMsgs[0].content).toContain('第一核心锚点拥有绝对最高权重')
    expect(initialMsgs[1].content).toContain('【第一核心锚点（绝对最高权重——')
    expect(initialMsgs[1].content).toContain('动作提议模块 Dr')
    expect(initialMsgs[1].content).toContain('单层 MLP')
    expect(initialMsgs[1].content.indexOf('【第一核心锚点（绝对最高权重——')).toBeLessThan(
      initialMsgs[1].content.indexOf('【低权重辅助参考')
    )
    expect(initialMsgs[1].content).not.toContain('SAPIEN')
    expect(initialMsgs[1].content).not.toContain('摩擦系数')

    const followUpMsgs = buildGroundedFollowUpGeneratorMessages({
      mode: 'followup',
      selectedExcerpt: 'SHOULD_NOT_APPEAR_ON_TURN_2',
      userQuestion: '为什么 L2 损失会导致模式平均？',
      quotedExcerpt: '直接回归单一朝向会落到两个成功簇中间',
      assistantReply:
        'L2 损失的最优解是条件期望，两个分离成功角度的平均角度往往会撞到物体。' +
        '重复细节填充。'.repeat(300) +
        'TAIL_TANGENT_DIFFUSION_POLICY_NEVER_LEAK'
    })
    expect(followUpMsgs[1].content).toContain('【第一核心锚点（绝对最高权重——')
    expect(followUpMsgs[1].content).toContain('为什么 L2 损失会导致模式平均')
    expect(followUpMsgs[1].content).toContain('直接回归单一朝向')
    expect(followUpMsgs[1].content).not.toContain('SHOULD_NOT_APPEAR_ON_TURN_2')
    expect(followUpMsgs[1].content).not.toContain('TAIL_TANGENT_DIFFUSION_POLICY_NEVER_LEAK')

    // Initial breakdown user prompt places selected text BEFORE low-weight context
    const initPrompt = buildInitialUserPrompt({
      pageNumber: 1,
      selectionType: 'text',
      selectedText: '我们人类在日常生活中与周围大量的物体进行交互。',
      hasImage: false,
      context: {
        paperTitle: 'Where2Act',
        paperAbstract: '',
        currentSection: '1. 引言',
        surroundingText: '1. 引言 我们人类在日常生活中与周围大量的物体进行交互。',
        crossReferences: [],
        relevantNotations: []
      }
    })
    expect(initPrompt.indexOf('【第一核心拆解对象（最高权重）】')).toBeLessThan(
      initPrompt.indexOf('【低权重局部参考上下文')
    )
  })

  it('parses JSON array, fenced JSON, object wrapper, and bullet list fallback cleanly', () => {
    expect(
      parseGroundedFollowUpResponse('```json\n["条件期望为何会撞到柜面？", "换 L1 损失会怎样？"]\n```')
    ).toEqual(['条件期望为何会撞到柜面？', '换 L1 损失会怎样？'])

    expect(
      parseGroundedFollowUpResponse('{"followUps": ["问题一：为什么维度是 10？", "问题二：MLP 层数影响？"]}')
    ).toEqual(['问题一：为什么维度是 10？', '问题二：MLP 层数影响？'])

    expect(parseGroundedFollowUpResponse('- 为什么需要采样多次？\n- 单隐层容量是否够用？')).toEqual([
      '为什么需要采样多次？',
      '单隐层容量是否够用？'
    ])

    const appended = appendFollowUpSection('正文内容', ['追问一？', '追问二？'])
    expect(appended).toBe('正文内容\n\n## 推荐追问\n- 追问一？\n- 追问二？')
  })

  it('uses refined 3-section breakdown headings with flexible inner style, prioritizes readerPersona, enforces on-demand visualization in implementation mode, and classifies Chinese/English content kinds', () => {
    const formulaPrompt = buildSystemPrompt('formula', 'technical', '始终先用一句话大白话总结再展开')
    expect(formulaPrompt).toContain('【最高优先级：用户阅读偏好提示词】')
    expect(formulaPrompt.indexOf('始终先用一句话大白话总结再展开')).toBeLessThan(
      formulaPrompt.indexOf('## 1. 核心直觉')
    )
    expect(formulaPrompt).toContain('## 1. 核心直觉')
    expect(formulaPrompt).toContain('## 2. 关键技术拆解')
    expect(formulaPrompt).toContain('## 3. 全文关联与局限')
    expect(formulaPrompt).toContain('切忌机械套模板')
    expect(formulaPrompt).toContain('切忌硬凑')

    const implPrompt = buildSystemPrompt('algorithm', 'implementation', '')
    expect(implPrompt).toContain('## 1. 核心实现思路')
    expect(implPrompt).toContain('## 2. 可运行 PyTorch 实现')
    expect(implPrompt).toContain('## 3. 关键工程注意点')
    expect(implPrompt).toContain('同一个可直接独立运行的 `python` 代码块')
    expect(implPrompt).toContain('预计耗时')
    expect(implPrompt).toContain('PyCharm')
    expect(implPrompt).toContain('模块化完整闭环')
    expect(implPrompt).toContain('不要写冗余的 `assert`')
    expect(implPrompt).toContain('严禁硬编码 `.cuda()`')
    expect(implPrompt).toContain('按需可视化原则')
    expect(implPrompt).toContain('except ImportError: pass')

    const followUpPrompt = buildFollowUpSystemPrompt({
      paperTitle: 'Test Paper',
      paperAbstract: '',
      currentSection: '3. Method',
      surroundingText: '',
      crossReferences: [],
      relevantNotations: []
    })
    expect(followUpPrompt).toContain('预计运行时间')
    expect(followUpPrompt).toContain('PyCharm')
    expect(followUpPrompt).toContain('不写冗余 `assert`')

    const fullChatPrompt = buildFullPaperChatSystemPrompt('论文全文节选')
    expect(fullChatPrompt).toContain('预计运行时间')
    expect(fullChatPrompt).toContain('PyCharm')

    // Regression guard: StructuredMarkdown must keep module-level MARKDOWN_COMPONENTS so CodePreBlock never unmounts on parent re-renders
    const structuredMdSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/companion/StructuredMarkdown.tsx'),
      'utf8'
    )
    expect(structuredMdSrc).toContain('const MARKDOWN_COMPONENTS = {')
    expect(structuredMdSrc).toContain('components={MARKDOWN_COMPONENTS}')
    expect(structuredMdSrc).toContain('skipPythonConfirmInSession')

    // Chinese + English content kind classification
    expect(guessContentKind('text', '由公式 (3) 定义的损失函数为 L = ||x - y||^2')).toBe('formula')
    expect(guessContentKind('text', '表 2 展示了在消融实验中的准确率与召回率对比')).toBe('table')
    expect(guessContentKind('text', '图 2 展示了编码器与解码器的整体网络架构')).toBe('figure')
    expect(guessContentKind('text', '算法 1 给出了迭代步骤与训练流程的伪代码')).toBe('algorithm')
    expect(
      guessContentKind('text', '我们可以拉动把手来打开抽屉，推门上的任意位置来关上它，或按下按钮来启动微波炉。')
    ).toBe('general')
    expect(guessContentKind('text', '动作提议模块通过条件生成网络对像素特征建模')).toBe('concept')
  })
})
