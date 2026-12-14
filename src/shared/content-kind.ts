import type { ContentKind, NormalizedRect } from './types'

/**
 * Classifies a highlighted text snippet or snipped PDF region into one of 6 breakdown content kinds.
 * Supports both English academic PDFs and Chinese / BabelDOC-translated PDFs.
 */
export function guessContentKind(
  selectionType: 'text' | 'region',
  text: string,
  rect?: NormalizedRect
): ContentKind {
  const trimmed = text.normalize('NFKC').trim()

  if (selectionType === 'region') {
    if (/(?:\b(?:table|tab\.)\s*\d|表\s*\d)/i.test(trimmed)) return 'table'
    if (
      /(?:\b(?:algorithm|alg\.|procedure|for\s+.*do|while\s+.*do)\b|算法\s*\d|伪代码)/i.test(trimmed)
    ) {
      return 'algorithm'
    }
    // Wide & relatively short region often corresponds to display equation
    if (
      rect &&
      rect.h < 0.14 &&
      rect.w > 0.25 &&
      /[=∑∫√∈∀∃θλσμℝ]|softmax|arg\s*max|log|exp|SO\(\d\)|SE\(\d\)/i.test(trimmed)
    ) {
      return 'formula'
    }
    if (rect && rect.h < 0.1 && trimmed.length < 140) return 'formula'
    return 'figure'
  }

  if (
    /[=∑∫√∈∀∃≈≤≥θλσμ∂∇ℝ]|\b(?:Eq\.?|Equation|softmax|argmin|argmax|KL|SO\(\d\)|SE\(\d\))\b|公式\s*\(?\d|损失函数|目标函数|概率分布/i.test(
      trimmed
    )
  ) {
    return 'formula'
  }
  if (
    /\b(?:Algorithm|pseudo-?code|Step\s+\d|O\([nmkd])\b|算法\s*\d|伪代码|迭代步骤|训练流程|推理流程|时间复杂度/i.test(
      trimmed
    )
  ) {
    return 'algorithm'
  }
  if (
    /\b(?:Table\s+\d|ablation|benchmark|F1|BLEU|accuracy|perplexity)\b|表\s*\d|消融实验|对比实验|定量结果|准确率|成功率|召回率|指标对比/i.test(
      trimmed
    )
  ) {
    return 'table'
  }
  if (
    /\b(?:Fig\.?|Figure\s+\d|architecture|encoder|decoder|backbone|pipeline)\b|图\s*\d|架构图|网络架构|流程图|主干网络|编码器|解码器|特征图/i.test(
      trimmed
    )
  ) {
    return 'figure'
  }

  // Short everyday/motivation prose without technical module/method terms -> general excerpt
  const hasTechnicalConceptCue =
    /[A-Za-z]{2,}|模块|网络|机制|策略|模型|特征|表示|可操作性|学习|感知|预测|优化|采样|梯度|正则|注意力|点云|像素/.test(
      trimmed
    )
  if (!hasTechnicalConceptCue && trimmed.length <= 220) {
    return 'general'
  }
  return 'concept'
}
