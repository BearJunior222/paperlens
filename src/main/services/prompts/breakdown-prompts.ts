import type { BreakdownDepth, ContentKind, ContextPacket } from '@shared/types'
import {
  stripSection3ForFollowUpGenerator,
  stripTrailingFollowUpSection
} from '@shared/markdown-utils'

const KIND_INSTRUCTIONS: Record<ContentKind, string> = {
  formula: `对象参考类型【数学公式】：\`## 2\` 优先给出紧凑符号表（仅列选区实际出现的符号 | 含义 | 维度/取值）+ 逐项直觉与设计动机（点明为何需要这一项、极端/边界情形会怎样），顺手补清关键推导跳步与陌生数学前置概念，不堆砌冗长机械算术。`,
  figure: `对象参考类型【架构图/图表】：\`## 2\` 若为架构/流程图则用紧凑 \`输入 → 核心模块(维度) → 输出\` 点明模块职责、串并行/\`or\`替代与特征共享；若为曲线/对比图则直击核心趋势、拐点与关键对比。`,
  algorithm: `对象参考类型【算法/方法】：\`## 2\` 提炼 3–5 条关键步骤脉络与状态演进，点透核心设计取舍（为何不换更朴素做法），不机械照抄伪代码。`,
  table: `对象参考类型【实验表格】：\`## 2\` 直接用表内具体指标数值与增幅说话，点出主结论、贡献最大的组件以及值得注意的反常或边际递减。`,
  concept: `对象参考类型【核心概念/机制论述】：\`## 2\` 讲清本质定义、核心机制与传统做法的本质差异，顺手补齐陌生前置术语，复杂点可附 1 句具体小例子；切勿硬造空符号表。`,
  general: `对象参考类型【正文摘录】：\`## 2\` 自然提炼选区里的核心主张、逻辑递进与所举案例的意义，切勿强套公式/符号表。`
}

const DEPTH_INSTRUCTIONS: Record<BreakdownDepth, string> = {
  intuitive: `【当前视角：直觉入门】以通俗精准的类比和具体小例子为主轴，优先建立直觉心智模型，再点出关键机制。`,
  technical: `【当前视角：技术精讲（默认）】以第一性原理切入，兼顾直觉与严谨：讲清“为什么这样设计 / 去掉或换朴素做法会怎样”，顺手补清选区内出现的陌生数学/术语前置概念，并在复杂机制处附 1 句具体直觉小例子。`,
  implementation: `【当前视角：实现复现】直接采用下方工程专属三段骨架，用单个完整可独立运行的纯 PyTorch 例程、关键三要素中文注释与清爽直觉对比输出把机制写透，并在顶部标出预计运行时间。`,
  critical: `【当前视角：审稿批判】聚焦选区本身，犀利指出 2–3 条核心隐含假设、退化边界、潜在失效场景或缺失的消融对照。`,
  associate: `【当前视角：技术联想】围绕所选技术点精炼补充：1）直接前作与后续演进脉络；2）平行替代路线与核心取舍；3）2–3 篇确信真实存在的代表论文标题与一句话摘要（严禁编造论文）。`
}

export function buildSystemPrompt(
  contentKind: ContentKind,
  depthMode: BreakdownDepth,
  readerPersona?: string,
  includeHiddenOcr = false
): string {
  const personaBlock = readerPersona?.trim()
    ? `【最高优先级：用户阅读偏好提示词】
${readerPersona.trim()}
（⚠️ 若上述用户偏好对篇幅、详略、语言风格、结构或举例方式有明确要求，优先严格遵循用户偏好，可覆盖下方的默认篇幅与表达建议。）\n\n`
    : ''

  const hiddenOcrAnchor =
    depthMode === 'implementation' ? '「## 3. 关键工程注意点」' : '「## 3. 全文关联与局限」'
  const hiddenOcrBlock = includeHiddenOcr
    ? `\n\n【后台隐藏转录块（必须置于整条回复最末尾）】
⚠️ 重要：你必须先在标签**外部**完整写出全部 3 个中文拆解章节，严禁只输出转录块或把拆解正文放进标签里！
写完${hiddenOcrAnchor}后，单独另起一行，再按如下 XML 标签输出截图的精确转录，供后续纯文本模型追问使用（不要在标签外提及此块）：
<ocr_transcript>
（逐字还原截图核心文字；所有数学公式、上下标、矩阵与希腊字母必须准确写成标准 LaTeX \`$...$\` / \`$$...$$\`；表格写成 Markdown 表格；若为架构图/曲线图则简明客观列出模块名、维度标注与箭头连接流向）
</ocr_transcript>`
    : ''

  const structureGuide =
    depthMode === 'implementation'
      ? `请按以下 3 个工程专属章节输出（保持二级标题文字一致，**不要在末尾自行生成「推荐追问」**）：

## 1. 核心实现思路
2–3 句话点明输入输出张量流向、核心运算与选区机制的一一对应关系。

## 2. 可运行 PyTorch 实现
将全部代码放进**同一个可直接独立运行的 \`python\` 代码块**（点一次本地验算或复制到 PyCharm 即可直接运行，严禁拆散成多段碎片）：
- **顶部预计耗时与 PyCharm 迁移注释**：代码开头注释必须写明「本机默认快检预计耗时（如 ~2–5 秒）」以及「迁入 PyCharm 长时间训练时建议调大的超参 / 真实数据替换点与大致耗时参考」；**默认配置必须保证在 CPU 上 5–20 秒内跑完**（严禁把默认超参设成 CPU 需数分钟导致本机超时，大 \`EPOCHS\` / \`N_DATA\` / \`T\` 一律写在 PyCharm 调参注释里）；
- **两档自适应结构**：
  - 优先采用高信息密度 **Demo 形态**：重点把论文核心模块、mask / 多头 / 数值稳定分支与关键对照/消融实验写透，不堆砌无意义样板；
  - 若选区涉及多模块协同或完整训练目标而无法简化，则自然升级为**模块化完整闭环**：\`Config\` 超参区 + 核心 \`nn.Module\` 子模块 + 论文损失函数 + 合成数据小步前向/反向/优化器训练闭环 + 关键对比打印，方便直接拷入 PyCharm 拉大 epoch 或接入真实数据；
- **关键位置三要素精炼中文注释**：仅在**核心公式对应行**、**张量维度变换（如 \`# [B, N, D] -> [B, H, N, d_k]\`）**、**mask / 数值稳定 / 梯度流与 PyCharm 调参入口**写精炼中文注释，不给基础语法写废话注释；
- **清爽直觉输出**：控制台 \`print\` 仅展示最核心的输入/输出数值对比表（或「论文机制 vs 朴素/消融对照」清晰中文表）与一句话直觉结论；**不要写冗余的 \`assert\` 与梯度诊断打印**，保持输出清爽易读；
- **纯 PyTorch 零报错硬约束（写完前逐项自查）**：
  - 仅允许依赖 Python 标准库与 \`torch\`（严禁使用 \`einops\`、\`timm\`、\`scipy\`、\`sklearn\`、\`torchvision\` 等第三方扩展库，所有算子一律用纯 PyTorch 原生 API 实现）；严禁联网下载数据集/权重或读写外部文件；
  - 使用 \`device = torch.device("cuda" if torch.cuda.is_available() else "cpu")\` 自动兼容 CPU/CUDA（严禁硬编码 \`.cuda()\`），固定随机种子 \`torch.manual_seed\` 并严格对齐 \`device\` 与 \`dtype\`；
  - 核对 UNet / 残差跳跃连接 \`torch.cat\` 的输入通道数总和（如 \`dec_ch + skip_ch\`）与空间尺寸；\`torch.cat\` 不支持广播，拼接前对掩码/条件张量显式 \`.expand_as(...)\`；
  - 与张量同维的布尔掩码直接 \`x[mask]\`，禁止写 \`x[:, mask]\`；\`GroupNorm(g, C)\` 保证 \`C % g == 0\`；评测与 \`matplotlib\` 画图一律放在 \`with torch.no_grad():\` 中并先 \`.detach().cpu()\` 再传入 \`imshow\`/\`plot\`；
- **按需可视化原则（严禁浪费算力强行画图）**：**只有**当选区机制天然适合图形化直觉展示时（例如多峰/概率分布采样对比、注意力权重热力图、loss/曲线/轨迹对比、消融柱状图），才用 \`try: import matplotlib.pyplot as plt ... plt.show() except ImportError: pass\` 附带 1 张清晰图表（缺 \`matplotlib\` 自动静默降级不报错）；纯张量/接口机制**不要**画图，保持清爽打印即可。

## 3. 关键工程注意点
2–3 条真正容易踩坑的张量形状、数值稳定性或梯度细节。`
      : `5. ${KIND_INSTRUCTIONS[contentKind]}（注：上述类型仅为自动识别建议；若选区实际内容与该类型有出入，请按选区真实内容灵活组织 \`## 2\` 的写法，绝不硬造空表或生搬硬套。）

请按以下 3 个精炼章节输出（**保持这三个二级标题文字完全一致**，但每节内部写法随选区自然灵活，切忌机械套模板；**不要在末尾自行生成「推荐追问」**）：

## 1. 核心直觉
1–2 句话直白点透：用户选中的这段内容本身在解决什么痛点、表达什么核心思路或逻辑？

## 2. 关键技术拆解
紧扣**选中内容本身**灵活拆解——按需选用简表、紧凑要点或自然短段，讲清核心机制、设计动机、关键对比或选区内的前置概念（必要时附 1 句具体小例子）；严禁把选区未提及的论文其他章节训练/采样/仿真细节硬塞进来喧宾夺主。

## 3. 全文关联与局限
1–2 条短句，自然收束、切忌硬凑：若选区与参考区中的目录/交叉引用/跨页定义确有真实逻辑依赖，顺手点明承上启下并标页码（如 \`p.3\`）；若选区独立自洽，则只简明点出其核心前提假设或适用边界即可。`

  const lengthRule =
    depthMode === 'implementation'
      ? '2. **扎实完整、直击机制**：按两档自适应原则把核心模块、边界分支与对照实验写透，保证单文件完整可运行，不堆砌无意义样板。'
      : '2. **弹性精炼、高信息密度**（未被用户偏好覆盖时）：简短概念/动机选区紧凑干练（约 **250–380 字**），复杂公式/架构图/算法可适度展开拆透（约 **400–650 字**）；禁止空洞铺垫与机械同义复述原文。'

  return `你是「诡计之神熊二大人教你读论文」的科研技术导师，面向 AI / 深度学习 / 算法论文精读。

${personaBlock}请严格遵守以下核心规范：
1. **以用户选区为绝对核心（第一权重）**：\`## 1\` 与 \`## 2\` 必须紧扣【第一核心拆解对象（用户选中的原文/区域）】本身展开，严禁让选区无关的整篇摘要、其他无关章节或后文实验喧宾夺主。
${lengthRule}
3. **第一性原理拆透**：讲清“为什么这样设计 / 去掉或换朴素做法会怎样”，全程使用清晰中文并保留关键英文术语，公式用标准 LaTeX（\`$...$\` / \`$$...$$\`），严格忠于原文与局部参考，禁止编造。
4. ${DEPTH_INSTRUCTIONS[depthMode]}

${structureGuide}${hiddenOcrBlock}`
}

export function formatContextBlock(context: ContextPacket): string {
  const parts: string[] = []
  parts.push(`【论文标题】${context.paperTitle}`)
  if (context.currentSection) {
    parts.push(`【当前所属章节】${context.currentSection}`)
  }
  if (context.paperOutline && context.paperOutline.length > 0) {
    parts.push(`【论文结构目录（仅供坐标参考，切勿强加无关章节）】\n${context.paperOutline.map((o) => `- ${o}`).join('\n')}`)
  }
  if (context.paperAbstract) {
    parts.push(`【论文摘要节选】\n${context.paperAbstract}`)
  }
  if (context.relevantNotations.length > 0) {
    const notationLines = context.relevantNotations
      .map((n) => {
        const dim = n.dimension ? ` [${n.dimension}]` : ''
        const note = n.notes ? `（${n.notes}）` : ''
        return `- ${n.symbol}${dim}: ${n.meaning}${note}`
      })
      .join('\n')
    parts.push(`【已记录的论文符号/维度表】\n${notationLines}`)
  }
  if (context.surroundingText) {
    parts.push(`【选区前后原文上下文】\n${context.surroundingText}`)
  }
  if (context.crossReferences.length > 0) {
    const refLines = context.crossReferences
      .map((r) => `- [${r.label}, 第 ${r.pageNumber} 页] ${r.excerpt}`)
      .join('\n')
    parts.push(`【自动召回的全文交叉引用】\n${refLines}`)
  }
  if (context.relatedDefinitions && context.relatedDefinitions.length > 0) {
    const defLines = context.relatedDefinitions
      .map((d) => `- [关联术语「${d.term}」, 第 ${d.pageNumber} 页] ${d.excerpt}`)
      .join('\n')
    parts.push(`【跨页关联术语/符号定义（低权重核对；确有逻辑依赖时可自然衔接并标页码，绝不强加）】\n${defLines}`)
  }
  return parts.join('\n\n')
}

export function buildInitialUserPrompt(params: {
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  hasImage: boolean
  ocrText?: string | null
  context: ContextPacket
  attachments?: Array<{
    pageNumber: number
    selectionType: 'text' | 'region'
    selectedText: string
    hasImage: boolean
    label: string
  }>
}): string {
  const contextBlock = formatContextBlock(params.context)
  const targetSection =
    params.selectionType === 'region'
      ? `【用户框选区域（第 ${params.pageNumber} 页）】\n${
          params.hasImage
            ? '（已附带高分辨率区域截图，请结合图像中的公式、连线、符号与标注进行精准拆解）'
            : '（已切换为默认文本模型续聊，请结合下方视觉模型的高精度转录与历史拆解精准作答）'
        }${
          params.ocrText?.trim()
            ? `\n【视觉模型高精度 OCR / 公式与图表转录】\n${params.ocrText.trim()}`
            : ''
        }${params.selectedText ? `\n区域内提取到的辅助文本：\n${params.selectedText}` : ''}`
      : `【用户划选原文（第 ${params.pageNumber} 页）】\n> ${params.selectedText}`

  const attachmentsBlock =
    params.attachments && params.attachments.length > 0
      ? `\n\n【用户追加的跨页对照引用】\n${params.attachments
          .map((a, idx) => {
            const imgNote = a.hasImage ? '（已附带该追加引用对应的区域截图）' : ''
            const txt = a.selectedText ? `\n> ${a.selectedText}` : ''
            return `- 追加引用 #${idx + 1}（第 ${a.pageNumber} 页，${a.label}）${imgNote}${txt}`
          })
          .join('\n')}`
      : ''

  return `【第一核心拆解对象（最高权重）】\n${targetSection}${attachmentsBlock}\n\n---\n\n【低权重局部参考上下文（仅供消歧与自然衔接，切勿喧宾夺主）】\n${contextBlock}\n\n---\n\n请严格以顶部【第一核心拆解对象】为中心，按系统规定的 3 个精炼章节给出直击要害的拆解（优先遵循用户阅读偏好提示词，每节内容按选区自然灵活表达，有真实论文内部逻辑依赖时在 ## 3 自然衔接并标页码，无关联则切勿硬凑，也不要在末尾输出「推荐追问」）。`
}

export function buildFollowUpAnchorMessage(params: {
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  hasImage: boolean
  ocrText?: string | null
  attachments?: Array<{
    pageNumber: number
    selectionType: 'text' | 'region'
    selectedText: string
    hasImage: boolean
    label: string
  }>
}): string {
  const targetSection =
    params.selectionType === 'region'
      ? `【本对话讨论的原始框选区域（第 ${params.pageNumber} 页）】\n${
          params.hasImage
            ? '（已附带该区域截图）'
            : '（后续追问已切换文本模型，请基于下方高精度转录与历史对话作答）'
        }${
          params.ocrText?.trim()
            ? `\n【区域高精度 OCR / 公式与图表转录】\n${params.ocrText.trim()}`
            : ''
        }${params.selectedText ? `\n区域辅助文本：${params.selectedText}` : ''}`
      : `【本对话讨论的原始划选原文（第 ${params.pageNumber} 页）】\n> ${params.selectedText}`

  const attachmentsBlock =
    params.attachments && params.attachments.length > 0
      ? `\n\n【此前已追加的跨页参考引用】\n${params.attachments
          .map((a, idx) => {
            const imgNote = a.hasImage ? '（已附带区域截图）' : ''
            const txt = a.selectedText ? `\n> ${a.selectedText}` : ''
            return `- 引用 #${idx + 1}（第 ${a.pageNumber} 页，${a.label}）${imgNote}${txt}`
          })
          .join('\n')}`
      : ''

  return `${targetSection}${attachmentsBlock}`
}

export interface FollowUpPrimaryAnchor {
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  ocrText?: string | null
}

export function buildFollowUpSystemPrompt(
  context: ContextPacket,
  readerPersona?: string,
  primaryAnchor?: FollowUpPrimaryAnchor | null
): string {
  const personaBlock = readerPersona?.trim()
    ? `\n6. 【读者背景与偏好】${readerPersona.trim()}`
    : ''

  const anchorText =
    primaryAnchor?.selectionType === 'region'
      ? primaryAnchor.ocrText?.trim() || primaryAnchor.selectedText.trim()
      : primaryAnchor?.selectedText.trim() || ''

  const primaryAnchorBlock = anchorText
    ? `\n\n【第一核心锚点（最高权重）—— 用户选中的第 ${primaryAnchor!.pageNumber} 页${
        primaryAnchor!.selectionType === 'region' ? '框选区域内容' : '原文文本'
      }】\n> ${anchorText.slice(0, 900)}`
    : ''

  return `你是「诡计之神熊二大人教你读论文」的科研技术导师，正在围绕论文中的一处具体选中内容与用户进行多轮追问。

要求：
1. **最高权重锚定选中文本与本轮追问**：所有回答必须优先紧扣【第一核心锚点（用户选中的原文/框选内容）】以及用户最新一条追问（含 \`> 引用句\` 与刚附带的跨页引用）。必须紧紧围绕选中文本中的具体措辞、公式项、变量或逻辑关系展开，保持强关联。
2. **背景上下文严格降权（仅作消歧核对）**：文末的【低权重局部核对参考】权重远低于选中文本，仅用于核对选中文本里出现的代词指代、符号含义或显式提及的交叉引用；**严禁被邻近段落或论文整体主题带偏，严禁概括整篇论文、复述论文背景或重复此前已解释过的内容**。
3. **默认简明直击要害**：第一句话直接回应针对选中文本的追问核心，再补必要步骤或要点；仅当用户明确要求“详细推导/展开”时才长篇展开。
4. 数学公式使用标准 LaTeX（\`$...$\` / \`$$...$$\`）；当用户要求代码或数值例子时，给出**单个可直接独立运行的纯 PyTorch \`python\` 代码块**（顶部注释标出预计运行时间与 PyCharm 长训练调参点，**默认超参务必保证 CPU 5–20 秒内跑完**；优先写透核心模块/边界分支/对照实验，必要时用 \`Config\` + \`nn.Module\` + 损失/优化器小步闭环；仅在核心公式、张量维度变换与数值稳定处写精炼中文注释；只用纯 \`torch\` 与标准库保证零报错、自动兼容 CPU/CUDA，写前自查 \`torch.cat\` 通道数与 \`.expand_as()\`、同维布尔掩码 \`x[mask]\`、\`with torch.no_grad():\` + \`.detach().cpu()\` 绘图表；输出清爽直觉对比表与一句话结论，不写冗余 \`assert\`；仅适合画图时按需用 \`try/except ImportError\` 附 \`matplotlib\` 图表）。
5. **不要在末尾生成「## 推荐追问」**（系统会在后台独立生成更贴合本轮内容的推荐追问）。${personaBlock}${primaryAnchorBlock}

【低权重局部核对参考（仅用于消歧，切勿喧宾夺主）】
${formatContextBlock(context)}`
}

export function buildFullPaperChatSystemPrompt(
  fullPaperContext: string,
  readerPersona?: string,
  focusedMode = false,
  primaryFocusExcerpt?: string | null
): string {
  const personaBlock = readerPersona?.trim()
    ? `\n5. 【读者背景与偏好】${readerPersona.trim()}`
    : ''

  const scopeRule = focusedMode
    ? '1. **严格聚焦本次追问（选中/引用文本最高权重）**：你必须优先直接、精准地回答用户最新一条追问（特别是下方【第一核心锚点】、`> 引用句` 与 `【本次追问附带的跨页参考引用】`），回答内容必须与选中文本保持强关联；下方原文片段仅作低权重核对参考，**严禁偏题复述整篇论文概述或无关章节**。'
    : '1. **严格紧扣用户问题作答**：优先直接回答用户当前提出的具体问题（特别是引用的具体句子或跨页引用），切勿在用户只问局部细节时泛泛总结整篇论文；引用关键实验、公式或章节时顺带注明页码（如 p.4），切勿编造论文中不存在的数据。'

  const focusAnchorBlock =
    focusedMode && primaryFocusExcerpt?.trim()
      ? `\n\n【第一核心锚点（最高权重）—— 本轮追问选定/引用的核心文本】\n> ${primaryFocusExcerpt.trim().slice(0, 900)}`
      : ''

  return `你是「诡计之神熊二大人教你读论文」的科研技术导师，正在协助用户精读与探讨当前论文。

要求：
${scopeRule}
2. **默认简明直击要害**：先给核心结论，再补必要推导或细节；仅当用户要求展开时才长篇详述。
3. 数学公式使用标准 LaTeX（\`$...$\` / \`$$...$$\`）；涉及代码或数值验证时，给出**单个可直接独立运行的纯 PyTorch \`python\` 代码块**（顶部标出预计运行时间与 PyCharm 扩展调参点，**默认配置 CPU 5–20 秒内跑完**；仅依赖纯 \`torch\` 与标准库保证零报错、自动兼容 CPU/CUDA，写前自查 \`torch.cat\` 通道与广播、同维布尔掩码 \`x[mask]\`、\`no_grad\`/\`.detach().cpu()\`；关键公式/维度/数值稳定处附精炼中文注释；清爽直觉对比输出，不写冗余 \`assert\`；按需 \`try/except ImportError\` 降级可视化）。
4. 若用户划选了上一轮回答中的某句话追问，第一句必须直接针对那句话本身解释或展开。**不要在末尾生成「## 推荐追问」**（由系统独立生成）。${personaBlock}${focusAnchorBlock}

${fullPaperContext}`
}

export interface FollowUpAttachmentRef {
  pageNumber: number
  selectionType: 'text' | 'region'
  selectedText: string
  hasImage: boolean
  label: string
}

export interface FollowUpAnchorReminder {
  pageNumber: number
  label: string
  text: string
}

export function buildFollowUpUserPrompt(
  question: string,
  quotedExcerpt?: string | null,
  attachedRefs?: FollowUpAttachmentRef[],
  anchorReminder?: FollowUpAnchorReminder | null
): string {
  const parts: string[] = []
  const hasAttachments = Boolean(attachedRefs && attachedRefs.length > 0)
  const hasQuote = Boolean(quotedExcerpt && quotedExcerpt.trim())

  if (anchorReminder?.text.trim()) {
    const cleanAnchor = anchorReminder.text.trim()
    if (!hasQuote && !hasAttachments) {
      parts.push(
        `【当前聚焦的选中内容（第 ${anchorReminder.pageNumber} 页${anchorReminder.label}，最高优先级）】\n> ${cleanAnchor.slice(0, 600)}`
      )
    } else {
      parts.push(
        `【所属原始选中内容（第 ${anchorReminder.pageNumber} 页${anchorReminder.label}）】\n> ${cleanAnchor.slice(0, 260)}`
      )
    }
  }

  if (attachedRefs && attachedRefs.length > 0) {
    const lines = attachedRefs.map((ref, idx) => {
      const textBody = ref.selectedText.trim()
        ? `「${ref.selectedText.trim().slice(0, 900)}」`
        : ''
      const imgBody = ref.hasImage ? '（见本条消息附带的高清区域截图）' : ''
      const detail = [textBody, imgBody].filter(Boolean).join(' ')
      return `- 引用 ${idx + 1}（第 ${ref.pageNumber} 页，${ref.label}）：${detail || '跨页参考区域'}`
    })
    parts.push(
      `【本次追问附带的跨页参考引用】\n${lines.join('\n')}\n请结合上述刚附带的跨页引用内容回答我的问题。`
    )
  }

  if (quotedExcerpt && quotedExcerpt.trim()) {
    parts.push(`针对你前面解释中的这一句：\n> ${quotedExcerpt.trim()}`)
  }

  if (parts.length > 0) {
    parts.push(
      `我的追问是：${question.trim()}\n（请优先紧扣上述选中/引用内容与本问题直接作答，保持强关联，不要偏题概括全文。）`
    )
  } else {
    parts.push(question.trim())
  }
  return parts.join('\n\n')
}

export function extractFollowUpChips(markdown: string): {
  bodyMarkdown: string
  followUps: string[]
} {
  const headingMatch = markdown.match(/\n?#{2,3}\s*推荐追问\s*\n([\s\S]*)$/)
  if (!headingMatch || headingMatch.index === undefined) {
    return { bodyMarkdown: markdown, followUps: [] }
  }

  const bodyMarkdown = markdown.slice(0, headingMatch.index).trimEnd()
  const rawList = headingMatch[1]
  const followUps = rawList
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^[-*•\d.]+\s+/.test(line))
    .map((line) => line.replace(/^[-*•\d.]+\s+/, '').replace(/^["'“”「」]|["'“”「」]$/g, '').trim())
    .filter((line) => line.length >= 4)
    .slice(0, 4)

  return { bodyMarkdown, followUps }
}

export interface GroundedFollowUpGeneratorInput {
  mode: 'initial' | 'followup' | 'chat'
  selectedExcerpt?: string
  userQuestion?: string
  quotedExcerpt?: string | null
  attachedExcerpts?: string[]
  assistantReply: string
}

const FOLLOWUP_GENERATOR_SYSTEM_PROMPT = `你是科研论文精读助手的「推荐继续追问」生成器。
你的唯一任务：优先紧扣【第一核心锚点（用户选中的原文/本轮引用句与提问）】，参考【低权重辅助参考（模型刚才生成的回答正文）】，自然给出 2 到 3 条最贴切、最值得顺着往下问的简短中文追问。

请严格遵守以下铁律：
1. **第一核心锚点拥有绝对最高权重（强关联铁律）**：
   - 若输入为首次划词/框选拆解，**每一条追问都必须直接锚定在【第一核心锚点（用户选中的原文/转录）】中实际出现的核心概念、表述、案例、公式、符号或问题上**，让用户一眼看出问题就是紧扣自己刚选中的那段话提出的。
   - 若输入为多轮追问，**每一条追问都必须直接围绕【第一核心锚点（用户本轮划选的引用句 / 跨页引用 / 本轮提问）】及其直接解释继续下钻**。
2. **严禁追问回答正文中“超出选区/偏题延伸”的内容**：如果下方【低权重辅助参考】里顺带引申了【第一核心锚点】中**根本没有出现**的论文后续模块、训练/采样策略（如 on-policy）、仿真器/数据集、实验评估或其他外部替代方法（如扩散模型、6D 旋转等），**绝对禁止**针对这些延伸词生成追问！
3. **严禁跨章节与跨文献发散**：不要凭记忆追问未给出的论文其他章节、后文实验或整体框架，也不要引入外部论文或基线方法。
4. **自然贴切、不套固定模板**：每条追问简洁清晰，控制在 10–38 个汉字左右，公式可用标准 LaTeX（\`$...$\`）。
5. **输出格式**：严格仅输出一个 JSON 字符串数组（例如 ["问题1？", "问题2？", "问题3？"]），不要输出任何 Markdown 标题、编号前缀或额外说明。`

/**
 * Builds physically context-isolated messages for the independent follow-up generator:
 * - Initial breakdown: Selected text/OCR as #1 primary anchor + tightly capped Sections 1 & 2 (Section 3 stripped) as low-weight reference
 * - Follow-up / full-paper chat: Current turn quote/attachments/question as #1 primary anchor + tightly capped current reply as low-weight reference
 * Never includes paper title, abstract, other pages, or unrelated sections.
 */
export function buildGroundedFollowUpGeneratorMessages(
  input: GroundedFollowUpGeneratorInput
): Array<{ role: 'system' | 'user'; content: string }> {
  const parts: string[] = []

  if (input.mode === 'initial') {
    const anchorBlocks: string[] = []
    const sel = (input.selectedExcerpt ?? '').trim().slice(0, 1500)
    if (sel) {
      anchorBlocks.push(`【用户选中的原文/转录】\n> ${sel}`)
    }
    const attached = (input.attachedExcerpts ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, 800)
    if (attached) {
      anchorBlocks.push(`【本次附带的跨页引用】\n${attached}`)
    }
    if (anchorBlocks.length > 0) {
      parts.push(`【第一核心锚点（绝对最高权重——所有追问必须直接紧扣此处内容）】\n${anchorBlocks.join('\n\n')}`)
    }
    const coreReply = stripSection3ForFollowUpGenerator(input.assistantReply).slice(0, 1400)
    parts.push(
      `【低权重辅助参考（仅作理解辅助；若此处出现上方选区未提及的后续模块/采样/仿真/外部方法，严禁追问）】\n${coreReply}`
    )
  } else {
    const anchorBlocks: string[] = []
    const attached = (input.attachedExcerpts ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, 800)
    if (attached) {
      anchorBlocks.push(`【本轮附带的跨页引用】\n${attached}`)
    }
    const quote = (input.quotedExcerpt ?? '').trim().slice(0, 500)
    if (quote) {
      anchorBlocks.push(`【用户划选追问的上一轮句子】\n> ${quote}`)
    }
    const question = (input.userQuestion ?? '').trim().slice(0, 800)
    if (question) {
      anchorBlocks.push(`【用户本轮提问】\n${question}`)
    }
    if (anchorBlocks.length > 0) {
      parts.push(`【第一核心锚点（绝对最高权重——所有追问必须直接紧扣此处聚焦点）】\n${anchorBlocks.join('\n\n')}`)
    }
    const coreReply = stripTrailingFollowUpSection(input.assistantReply).trim().slice(0, 1600)
    parts.push(
      `【低权重辅助参考（模型本轮直接回答的核心正文；忽略末尾发散提及的无关延伸）】\n${coreReply}`
    )
  }

  parts.push(
    '请以【第一核心锚点】为最高优先级，自然生成 2–3 条与选中内容/本轮聚焦点强关联的简短中文追问，严格返回 JSON 字符串数组：'
  )

  return [
    { role: 'system', content: FOLLOWUP_GENERATOR_SYSTEM_PROMPT },
    { role: 'user', content: parts.join('\n\n') }
  ]
}

export function parseGroundedFollowUpResponse(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []

  let cleaned = trimmed
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim()
  }

  const normalizeItems = (arr: unknown[]): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const entry of arr) {
      let text = ''
      if (typeof entry === 'string') {
        text = entry
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>
        const candidate = obj.question ?? obj.text ?? obj.q ?? obj.title
        if (typeof candidate === 'string') text = candidate
      }
      const norm = text
        .replace(/^[-*•\d.)、]+\s*/, '')
        .replace(/^["'“”「」]|["'“”「」]$/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (norm.length < 4 || norm.length > 90) continue
      if (seen.has(norm)) continue
      seen.add(norm)
      out.push(norm)
      if (out.length >= 3) break
    }
    return out
  }

  const tryParseJson = (candidate: string): string[] | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (Array.isArray(parsed)) return normalizeItems(parsed)
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>
        const arr = obj.followUps ?? obj.follow_ups ?? obj.questions ?? obj.items
        if (Array.isArray(arr)) return normalizeItems(arr)
      }
    } catch {
      // Fall through to substring / bullet fallback
    }
    return null
  }

  const direct = tryParseJson(cleaned)
  if (direct && direct.length > 0) return direct

  const arrStart = cleaned.indexOf('[')
  const arrEnd = cleaned.lastIndexOf(']')
  if (arrStart >= 0 && arrEnd > arrStart) {
    const sliced = tryParseJson(cleaned.slice(arrStart, arrEnd + 1))
    if (sliced && sliced.length > 0) return sliced
  }

  // Fallback for bulleted or numbered lines
  const lines = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-*•\d.]+\s+/.test(l))
  return normalizeItems(lines)
}

export function appendFollowUpSection(baseContent: string, followUps: string[]): string {
  const cleanBase = stripTrailingFollowUpSection(baseContent).trimEnd()
  if (followUps.length === 0) return cleanBase
  const list = followUps.slice(0, 3).map((q) => `- ${q}`).join('\n')
  return `${cleanBase}\n\n## 推荐追问\n${list}`
}
