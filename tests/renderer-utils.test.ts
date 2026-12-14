import fs from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'
import {
  normalizeMathDelimiters,
  splitStructuredMarkdown
} from '../src/shared/markdown-utils'

describe('normalizeMathDelimiters', () => {
  it('converts LaTeX bracket/paren delimiters to dollar delimiters for KaTeX', () => {
    const input = 'Inline \\(x^2 + y^2\\) and block \\[\\sum_{i=1}^n x_i\\].'
    const output = normalizeMathDelimiters(input)
    expect(output).toContain('$x^2 + y^2$')
    expect(output).toContain('$$\n\\sum_{i=1}^n x_i\n$$')
  })
})

describe('splitStructuredMarkdown', () => {
  it('splits structured 4-part breakdown into collapsible sections and follow-up chips', () => {
    const md = `## 1. 核心直觉
直观解释。

## 2. 技术逐层拆解
公式推导。

## 3. 与全文的关联
承上启下。

## 4. 隐含假设与局限
边界条件。

## 推荐追问
- 追问一：为什么需要缩放？
- 追问二：维度变化是怎样的？`

    const parsed = splitStructuredMarkdown(md)
    expect(parsed.sections).toHaveLength(4)
    expect(parsed.sections[0].title).toBe('1. 核心直觉')
    expect(parsed.sections[1].body).toBe('公式推导。')
    expect(parsed.followUps).toEqual([
      '追问一：为什么需要缩放？',
      '追问二：维度变化是怎样的？'
    ])
  })

  it('preserves full multi-heading body in parsed.body so non-structured follow-ups never drop sections', () => {
    const md = `开头一小段引子，先说明讨论范围。

## 一、引用拆成四个设计决策
这里是第一大节详细表格与推导内容。

## 二、为什么不能直接回归
这里是第二大节核心分析内容。

## 推荐追问
- 噪声维度 z 如何选择？
- 推理阶段采样多少个候选？`

    const parsed = splitStructuredMarkdown(md)
    expect(parsed.intro).toBe('开头一小段引子，先说明讨论范围。')
    expect(parsed.sections).toHaveLength(2)
    expect(parsed.body).toContain('开头一小段引子')
    expect(parsed.body).toContain('## 一、引用拆成四个设计决策')
    expect(parsed.body).toContain('## 二、为什么不能直接回归')
    expect(parsed.body).not.toContain('## 推荐追问')
    expect(parsed.followUps).toEqual(['噪声维度 z 如何选择？', '推理阶段采样多少个候选？'])
  })
})

describe('React Rules of Hooks guard for modal components', () => {
  it('never invokes hooks after top-level early `if (!...) return null` in modals', () => {
    const modalFiles = [
      'src/renderer/src/components/settings/ModelSettingsModal.tsx',
      'src/renderer/src/components/library/PaperDiscoveryModal.tsx',
      'src/renderer/src/components/reader/PaperDigestModal.tsx'
    ]
    const hookRe = /\buse(?:State|Effect|Memo|Callback|Ref)\s*(?:<[^>]*>)?\s*\(/
    for (const relPath of modalFiles) {
      const lines = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8').split(/\r?\n/)
      const earlyReturnIdx = lines.findIndex((line) => /^  if \([^)]*\) return null\s*$/.test(line))
      expect(earlyReturnIdx, `${relPath} should have a top-level early return`).toBeGreaterThan(-1)
      const violations = lines
        .slice(earlyReturnIdx + 1)
        .map((line, offset) => ({ lineNumber: earlyReturnIdx + 2 + offset, text: line.trim() }))
        .filter(({ text }) => hookRe.test(text))
      expect(violations, `${relPath} has hooks after early return`).toEqual([])
    }
  })
})
